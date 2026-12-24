import * as Sentry from '@sentry/nuxt'
import { createError } from 'h3'
import { readJsonBody } from '../../utils/readJsonBody'
import { buildCfRequest, describeCfRequest, requireCfCommand, sendCfRequest } from '../../utils/cfCommand'
import { describeCfErrors, invalidateCfCache, isRedirectRulesetCreate } from '../../utils/cfFetch'
import { forgetRenewals } from '../../utils/renewals'
import { userConnections } from '../../utils/connections'
import { MISSING_PERMISSION_CODES } from '#shared/utils/cloudflare'
import { refusal } from '../../utils/access'
import { log, logText } from '../../../shared/utils/log'
import { consoleRunFacts } from '../../../shared/utils/sentry'

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value)

const GUARDED_COMMANDS = {
	'registrar registrations create':
		'Register domains on the Registrar page, which shows Cloudflare’s quote and checks the price again just before buying.'
}

// These commands only read account data, including the POST that checks availability.
const registrar = {
	validResult: (result) => Array.isArray(result?.domains),
	statuses: [403],
	code: 10000,
	reason: 'Authentication error',
	message:
		'Check the Registrar permission for this account. Registrar Domains Read allows lookups and Admin allows purchases.'
}
const LOOKUPS = new Map([
	['registrar registrations check', registrar],
	['registrar registrations search', registrar],
	['registrar registrations list', { ...registrar, validResult: Array.isArray }],
	[
		'builds limits get',
		{
			// Paid accounts can omit both build-minute fields.
			validResult: isObject,
			statuses: [403],
			code: 10000,
			reason: 'Authentication error',
			message:
				'Check that this connection has Workers CI Read, Workers CI Write or Workers Metadata Read-Only for this account.',
			logRefusal: true
		}
	],
	[
		'billing usage get-account-usage-v2',
		{
			validResult: Array.isArray,
			statuses: [400, 401, 403],
			code: 1171,
			reason: 'billable-usage.api.resource.insufficient_permissions',
			message: 'This connection is not authorised to read billable usage for this account.'
		}
	]
])

// Runs any cf API command with the flags the console collected, or with dryRun just describes
// the request, as `cf <command> --dry-run` does.
// Body: { apiKey, command, zone?, account?, accountOfZone?, target?, args?, flags?, body?, files?, dryRun? }
// Answers with Cloudflare's envelope plus `request`, the dry-run description of what was sent.
export default defineEventHandler(async (event) => {
	try {
		const input = await readJsonBody(event)
		const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
		if (!apiKey) throw createError({ statusCode: 400, message: 'API key is required' })
		for (const key of ['args', 'flags', 'files']) {
			if (input[key] !== undefined && !isObject(input[key])) {
				throw createError({ statusCode: 400, message: `${key} must be a JSON object` })
			}
		}
		if (input.target !== undefined && input.target !== 'zone' && input.target !== 'account') {
			throw createError({ statusCode: 400, message: 'target must be zone or account' })
		}

		const command = await requireCfCommand(input.command)
		// The request body isn't collected for this route (it can hold any secret a command
		// takes), so errors and logs carry this summary: the command and its non-secret inputs.
		const facts = consoleRunFacts(command, input)
		Sentry.setContext('console', facts)
		// Registering a domain is charged and can't be refunded. The Registrar page checks the
		// price again just before it buys, as cf does, so real runs go there instead.
		if (GUARDED_COMMANDS[command.command] && input.dryRun !== true) {
			throw createError({ statusCode: 400, message: GUARDED_COMMANDS[command.command] })
		}
		let request
		try {
			request = await buildCfRequest(command, {
				apiKey,
				zone: input.zone,
				account: input.account,
				accountOfZone: input.accountOfZone,
				target: input.target,
				args: input.args,
				flags: input.flags,
				body: input.body,
				files: input.files
			})
		} catch (error) {
			// Looking up a zone name or the token's account failed at Cloudflare.
			if (error?.envelope) return error.envelope
			throw error
		}
		if (event.context.access?.shared) {
			const reason = refusal({ path: '/api/cf/run', command, request, shared: event.context.access })
			if (reason) throw createError({ statusCode: 403, message: reason, data: { reason: 'not_shared' } })
		}
		const described = describeCfRequest(command, request)
		const lookup = LOOKUPS.get(command.command)
		if (lookup) described.readOnly = true

		if (input.dryRun === true) {
			return { success: true, errors: [], messages: [], result: null, request: described, dryRun: true }
		}

		const response = await sendCfRequest(apiKey, command, request, { lookup })
		const user = event.context.user
		// Keep the redaction marker out of the log's own body field.
		const { body: requestBody, ...inputs } = facts
		const outcome = {
			...inputs,
			requestBody,
			requestPath: request.path,
			zoneId: request.zoneId,
			accountId: request.accountId,
			shared: event.context.access?.shared || undefined,
			userId: user?.id
		}
		// A change made here can affect any page's cached reads, so drop them all for this token.
		if (response?.success && command.method !== 'GET' && !lookup) {
			invalidateCfCache({ apiKey })
			if (command.command.startsWith('registrar ')) forgetRenewals()
			log.info('console', logText`${command.command} succeeded (${command.method})`, {
				...outcome,
				outcome: 'success'
			})
		} else if (!response?.success) {
			// cfFetch reports unexpected failures for these requests. Keep just the audit here.
			const reported = lookup || isRedirectRulesetCreate(request)
			const write = reported ? log.info : log.warn
			write('console', logText`${command.command}: ${lookup ? 'lookup failed' : 'Cloudflare refused it'}`, {
				...outcome,
				outcome: 'refused',
				cfErrors: reported ? undefined : describeCfErrors(response),
				cfErrorCodes:
					reported && Array.isArray(response?.errors)
						? response.errors.map((error) => error?.code).filter(Number.isInteger)
						: undefined
			})
		}
		// Identify the caller’s own token on a refusal so they can edit the right one.
		// A shared zone must never reveal its owner's connection.
		if (
			command.command.startsWith('registrar ') &&
			!event.context.access?.shared &&
			!response?.success &&
			Array.isArray(response?.errors) &&
			response.errors.length &&
			response.errors.every((error) => MISSING_PERMISSION_CODES.has(error?.code) && !error.error_chain?.length)
		) {
			const row = userConnections(user.id).find((item) => item.id === event.context.connectionId)
			if (row)
				return {
					...response,
					request: described,
					registrarAccess: { id: row.id, accountOwned: !row.cf_token_id }
				}
		}
		return { ...response, request: described }
	} catch (error) {
		if (error?.statusCode) throw error
		throw createError({
			statusCode: 500,
			cause: error,
			message: error?.message || 'Unknown error'
		})
	}
})
