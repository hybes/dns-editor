import { createError } from 'h3'
import { readJsonBody } from '../../utils/readJsonBody'
import { buildCloudflareDnsPayload } from '../../utils/dnsEditor'
import { isCloudflareId, readId } from '../../utils/ids'
import { invalidateCfCache } from '../../utils/cfFetch'
import { cfCommand, cfCommandPath } from '../../utils/cfCommand'
import { log, logText } from '../../../shared/utils/log'
import { applyDnsReview } from '../../utils/dnsReviews'

export default defineEventHandler(async (event) => {
	try {
		const body = await readJsonBody(event)

		if (!body.apiKey) {
			throw createError({ statusCode: 400, message: 'API key is required' })
		}

		const zoneId = readId(body.currZone, 'Zone ID')
		const deadline = Date.now() + 60000

		return await applyDnsReview(event, zoneId, body, async (changes) => {
			// Each result echoes the change's `key` so the page can show the outcome next to it.
			const results = []
			const fail = (change, message, code, uncertain = false) =>
				results.push({
					key: change?.key ?? null,
					action: change?.action,
					type: change?.type,
					name: change?.name,
					success: false,
					uncertain,
					message,
					code
				})

			// One at a time, so a CNAME update and another record at the same name can't race.
			for (const change of changes) {
				// Leave time for the final provider reply before the browser timeout.
				if (Date.now() >= deadline) {
					fail(change, 'Skipped because the previous requests took too long. Check again.')
					continue
				}
				if (!change || (change.action !== 'create' && change.action !== 'update')) {
					fail(change, 'Only create and update changes can be applied')
					continue
				}

				const payload = buildCloudflareDnsPayload(change)
				if (!payload) {
					fail(change, 'This record is incomplete or its type isn’t supported')
					continue
				}

				const isUpdate = change.action === 'update'
				if (isUpdate && !isCloudflareId(change.existingRecordId)) {
					fail(change, 'The record to update has no ID. Analyse the instructions again.')
					continue
				}

				// A network failure only fails this change, so the changes already made are still
				// reported and the cache below is still cleared.
				let response
				try {
					response = await cfCommand({
						apiKey: body.apiKey,
						command: isUpdate ? 'dns records edit' : 'dns records create',
						zone: zoneId,
						args: isUpdate ? { 'dns-record-id': change.existingRecordId } : undefined,
						body: isUpdate ? { content: payload.content } : payload
					})
				} catch {
					fail(
						{ ...change, type: payload.type, name: payload.name },
						'No confirmation from Cloudflare. Check the record before retrying.',
						undefined,
						true
					)
					continue
				}

				if (
					response?.success &&
					isCloudflareId(response.result?.id) &&
					(!isUpdate || response.result.id === change.existingRecordId)
				) {
					results.push({
						key: change.key ?? null,
						action: change.action,
						type: payload.type,
						name: payload.name,
						success: true
					})
					continue
				}

				const error = response?.errors?.[0]
				fail(
					{ ...change, type: payload.type, name: payload.name },
					error?.message || 'Cloudflare did not confirm the change. Check again.',
					error?.code,
					!error
				)
			}

			const created = results.filter((item) => item.success && item.action === 'create').length
			const updated = results.filter((item) => item.success && item.action === 'update').length
			const failures = results.filter((item) => !item.success)

			invalidateCfCache({ apiKey: body.apiKey, paths: [await cfCommandPath('zones get', { zone: zoneId })] })
			const write = failures.length ? log.warn : log.info
			write('ai-editor', logText`${created} created, ${updated} updated, ${failures.length} failed`, {
				zoneId,
				userId: event.context.user.id
			})
			// success:false whenever any change failed, so a partial apply can't pass for a full one.
			// The per-change results carry each reason.
			return {
				success: failures.length === 0,
				errors: failures.length
					? [
							{
								code: failures[0].code,
								message: `${failures.length} of ${results.length} changes failed: ${failures[0].message}`
							}
						]
					: [],
				result: { created, updated, failed: failures.length, results }
			}
		})
	} catch (error) {
		if (error?.statusCode) throw error
		throw createError({
			statusCode: 500,
			cause: error,
			message: 'Couldn’t confirm the changes. Check again before retrying.'
		})
	}
})
