#!/usr/bin/env node
// End-to-end checks of accounts, connections and sharing against the built server
// (.output, from `npm run build`) and a stand-in Cloudflare API and Cap server, so nothing reaches
// Cloudflare or cap.brth.uk.
// Two people sign up; the owner connects a Cloudflare token and shares one domain; the checks
// then make sure the other person can do exactly what they were given, and nothing more.
//
//   npm run build && npm run test:e2e

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const APP_PORT = 3997
const CF_PORT = 3998
const APP = `http://127.0.0.1:${APP_PORT}`
const OWNER_TOKEN = 'owner-token-0123456789abcdefghij'
const SETUP_TOKEN = 'setup-token-0123456789abcdefghij'
const MADE_TOKEN = 'made-token-0123456789abcdefghijk'
const ACCOUNT = 'a'.repeat(32)
const OTHER_ACCOUNT = 'c'.repeat(32)
const Z1 = '1'.repeat(32)
const Z2 = '2'.repeat(32)
const Z3 = '3'.repeat(32)
const Z4 = '4'.repeat(32)
const BUCKET = `dm-${Z1}`
const RECORD = 'f'.repeat(32)
const ZONE_FILE = '; café\r\nexample.com.\t300\tIN\tA\t192.0.2.1\r\n'
let exportBody = ZONE_FILE
let recordsReply = null
const assistantRequests = []
let dnsToolRequest = null
let checkRows = null
const CAP_SITE_KEY = 'e2esitekey'
const CAP_SECRET = 'cap-secret-0123456789abcdefghij'

if (!existsSync('.output/server/index.mjs')) {
	console.error('Build the app first: npm run build')
	process.exit(1)
}

// --- A stand-in Cloudflare ------------------------------------------------------------------

const zones = [
	{ id: Z1, name: 'example.com', status: 'active', account: { id: ACCOUNT, name: 'Owner' }, plan: { name: 'Free' } },
	{ id: Z2, name: 'private.com', status: 'active', account: { id: ACCOUNT, name: 'Owner' }, plan: { name: 'Free' } },
	{ id: Z3, name: 'shop-demo.com', status: 'active', account: { id: ACCOUNT, name: 'Owner' } },
	{ id: Z4, name: 'shop--demo.com', status: 'active', account: { id: ACCOUNT, name: 'Owner' } }
]
const tokens = {
	[OWNER_TOKEN]: { id: 'tok-owner', zones: [Z1, Z2, Z3, Z4] },
	[MADE_TOKEN]: { id: 'tok-made', zones: [Z1, Z2, Z3, Z4] },
	[SETUP_TOKEN]: { id: 'tok-setup', zones: [], maker: true }
}
const seen = []
let rejectMadeToken = false
let failSetupDeletion = false
let registrarGroup = 'Registrar Domains Admin'
let ideasRequest
let lookupReplies = []
let rulesetErrors = []
const buckets = new Set([BUCKET, 'shop-demo-com'])
const permissionGroups = [
	...[
		'Zone Read',
		'DNS Write',
		'Zone Settings Write',
		'Analytics Read',
		'Zone WAF Write',
		'Dynamic URL Redirects Write',
		'Origin Write',
		'Config Settings Write',
		'Zone Transform Rules Write',
		'Cache Settings Write',
		'Custom Errors Write',
		'Response Compression Write',
		'Bot Management Write'
	].map((name) => ({ name, scopes: ['com.cloudflare.api.account.zone'] })),
	...[
		'Account Settings Write',
		'Account Analytics Read',
		'Workers R2 Storage Write',
		'Billing Read',
		'Turnstile Write',
		'DNS Firewall Write',
		'DNS Views Write',
		'Registrar Domains Admin'
	].map((name) => ({ name, scopes: ['com.cloudflare.api.account'] }))
].map((group, index) => ({ ...group, id: `group-${index}` }))

const send = (res, status, body) => {
	res.writeHead(status, { 'content-type': 'application/json' })
	res.end(JSON.stringify(body))
}
const ok = (res, result, extra = {}) => send(res, 200, { success: true, errors: [], messages: [], result, ...extra })
const refuse = (res, code = 10000, message = 'Authentication error') =>
	send(res, 403, { success: false, errors: [{ code, message }], messages: [], result: null })

// --- A stand-in Cap Standalone, answering as cap.brth.uk does (standalone/src/siteverify.js) ---

const capTokens = new Set()
const capCalls = []
// 'up', 'down' (answers 503), 'gone' (drops the connection) or 'wrong-secret' (as if
// NUXT_CAP_SECRET_KEY were wrong)
let capMode = 'up'
let capCount = 0
// A token the widget would have got by solving a challenge.
const capToken = () => {
	const token = `${CAP_SITE_KEY}:${++capCount}:${randomBytes(12).toString('hex')}`
	capTokens.add(token)
	return token
}
function siteverify(res, siteKey, body) {
	capCalls.push(body)
	if (capMode === 'down') return send(res, 503, { error: 'Service Unavailable' })
	if (capMode === 'gone') return res.socket.destroy()
	const response = String(body?.response || '')
	if (response.split(':').length !== 3)
		return send(res, 400, { success: false, error: 'Missing required parameters' })
	if (!response.startsWith(siteKey)) return send(res, 404, { success: false, error: 'Invalid site key or secret' })
	if (capMode === 'wrong-secret' || body.secret !== CAP_SECRET || siteKey !== CAP_SITE_KEY) {
		return send(res, 403, { success: false, error: 'Invalid site key or secret' })
	}
	if (!capTokens.delete(response)) return send(res, 404, { success: false, error: 'Token not found' })
	return send(res, 200, { success: true })
}

const cloudflare = createServer((req, res) => {
	let raw = ''
	req.on('data', (chunk) => (raw += chunk))
	req.on('end', () => {
		const url = new URL(req.url, 'http://x')
		if (url.pathname === '/v1/responses') {
			const request = JSON.parse(raw)
			assistantRequests.push(request)
			const prompt = request.input.filter((item) => item.role === 'user').at(-1)?.content
			const results = request.input.filter((item) => item.type === 'function_call_output')
			const reply = (output) =>
				send(res, 200, { id: 'resp_test', object: 'response', status: 'completed', output })
			if (prompt === 'upstream failure') return send(res, 403, { error: { message: 'private provider error' } })
			if (!results.length || (prompt === 'Review mail and FTP' && results.length === 1) || prompt === 'endless') {
				const scope =
					prompt === 'outside' || results.length || (/ftp/i.test(prompt) && prompt !== 'Review mail and FTP')
						? 'record'
						: /zone|first|alias/i.test(prompt)
							? 'zone'
							: 'email'
				const args = {
					scope,
					record_type: scope === 'record' ? 'CNAME' : '',
					name: prompt === 'outside' ? 'elsewhere.test.' : scope === 'record' ? 'ftp' : ''
				}
				return reply([
					{ type: 'reasoning', id: 'rs_test', summary: [], encrypted_content: 'opaque-state' },
					{
						type: 'function_call',
						id: 'fc_test',
						call_id: 'call_' + results.length,
						name: prompt === 'hostile' ? 'edit_dns' : 'inspect_dns',
						arguments: JSON.stringify(args)
					}
				])
			}
			const following = request.input.some((item) => item.role === 'assistant')
			const alias = results.some((r) => r.output.includes('NXDOMAIN'))
			const value = {
				answer:
					prompt === 'false success'
						? 'Added the SPF TXT record.'
						: following
							? 'Keep the selectors for now. The sending service can rotate keys, so more than one can be in use.'
							: alias
								? 'The FTP alias is published, but its destination doesn’t exist. Both public resolvers returned NXDOMAIN.'
								: 'The mail records include a separate Amazon SES sender. Several DKIM selectors can be valid at the same time.',
				suggestions: alias
					? ['Confirm the current target with your host before changing the alias.']
					: [
							'Check a recent message from each sender. Match the DKIM selector in the signature to the published key.'
						],
				question: following ? '' : alias ? 'Do you still use FTP?' : 'Which services send mail for you?'
			}
			return reply([
				{
					id: 'msg_test',
					type: 'message',
					role: 'assistant',
					status: 'completed',
					content: [{ type: 'output_text', text: JSON.stringify(value), annotations: [] }]
				}
			])
		}
		if (url.pathname === '/v1/chat/completions') {
			const input = JSON.parse(raw)
			if (input.response_format?.json_schema?.name === 'domain_ideas') {
				ideasRequest = input
				const { brief, favourites } = JSON.parse(input.messages.at(-1).content)
				if (brief === 'malformed') return send(res, 200, { choices: [{ message: { content: 'not JSON' } }] })
				if (brief === 'outage') return send(res, 503, { error: { message: 'private provider error' } })
				const names =
					brief === 'empty'
						? []
						: [
								'Quill',
								'quill',
								'example.com',
								'invalid-name',
								'name with spaces',
								'abc123',
								null,
								{},
								'toolongforlimit',
								'keynote',
								'inkpad',
								'typeset',
								'wordmill',
								'inkwell',
								'typebeat',
								'lyric',
								...(favourites.length ? ['inkdrop', 'scripty', 'letterly', 'papernest', 'tapnote'] : [])
							]
				return send(res, 200, {
					choices: [{ message: { role: 'assistant', content: JSON.stringify({ names }) } }]
				})
			}
			if (input.tools?.[0].function.name !== 'inspect_dns') return refuse(res)
			dnsToolRequest = input
			if (input.messages.at(-1).content === 'outage')
				return send(res, 503, { error: { message: 'private provider error' } })
			const plan = {
				checks: ['email', 'write'],
				records: [
					{ type: 'TXT', name: '@', content: 'forged', priority: null },
					{ type: 'A', name: 'other.test.', content: '192.0.2.1', priority: null },
					{ type: 'TXT', name: '@', content: 'provider-code', priority: null }
				]
			}
			return send(res, 200, {
				choices: [
					{
						message: {
							content: 'Added the SPF TXT record',
							tool_calls: [
								{ type: 'function', function: { name: 'inspect_dns', arguments: JSON.stringify(plan) } }
							]
						}
					}
				]
			})
		}
		const capPath = url.pathname.match(/^\/cap\/([^/]+)\/siteverify$/)
		if (capPath) {
			let capBody = null
			try {
				capBody = JSON.parse(raw)
			} catch {
				// Cap would refuse it.
			}
			return siteverify(res, capPath[1], capBody)
		}
		const path = url.pathname.replace('/client/v4', '')
		const token = String(req.headers.authorization || '').replace('Bearer ', '')
		const who = tokens[token]
		let requestBody
		try {
			requestBody = JSON.parse(raw || '{}')
		} catch {
			requestBody = raw
		}
		seen.push({ method: req.method, path, token, body: requestBody })
		if (!who) return send(res, 401, { success: false, errors: [{ code: 1000, message: 'Invalid API Token' }] })
		const canSee = (zoneId) => who.zones.includes(zoneId)
		let match
		if (path === '/user/tokens/verify') return ok(res, { id: who.id, status: 'active' })
		if (path === '/user/tokens/permission_groups') {
			if (!who.maker) return refuse(res)
			return ok(res, [
				...permissionGroups.map((group) =>
					group.name === 'Registrar Domains Admin' ? { ...group, name: registrarGroup } : group
				),
				{ id: 'sandbox-only', name: 'Registrar Sandbox Write', scopes: ['com.cloudflare.api.account'] }
			])
		}
		if (path === '/user/tokens' && req.method === 'POST')
			return who.maker ? ok(res, { id: 'tok-made', value: MADE_TOKEN }) : refuse(res)
		if ((match = path.match(/^\/user\/tokens\/([\w-]+)$/)) && req.method === 'DELETE') {
			if (failSetupDeletion && match[1] === 'tok-setup') return refuse(res)
			return ok(res, { id: match[1] })
		}
		if (path === '/zones') {
			if (rejectMadeToken && token === MADE_TOKEN) return refuse(res)
			const name = url.searchParams.get('name')
			const list = zones.filter((zone) => canSee(zone.id) && (!name || zone.name === name))
			return ok(res, list, { result_info: { page: 1, total_pages: 1, count: list.length } })
		}
		if (path === '/accounts')
			return ok(res, who.zones.length ? [{ id: ACCOUNT, name: 'Owner' }] : [], {
				result_info: { total_pages: 1 }
			})
		if ((match = path.match(/^\/zones\/(\w+)$/))) {
			return canSee(match[1])
				? ok(
						res,
						zones.find((zone) => zone.id === match[1])
					)
				: refuse(res, 7003, 'Could not route')
		}
		if (path === `/zones/${Z1}/dns_records/import` && req.method === 'POST') {
			const form = new Request(url, { method: 'POST', headers: req.headers, body: raw })
			form.formData()
				.then(async (fields) => {
					const file = fields.get('file')
					if ((await file?.text()) !== ZONE_FILE || fields.get('proxied') !== 'false') return refuse(res)
					ok(res, { recs_added: 1, total_records_parsed: 1 })
				})
				.catch(() => refuse(res))
			return
		}
		if ((match = path.match(/^\/zones\/(\w+)\/dns_records(?:\/(\w+))?$/))) {
			if (!canSee(match[1])) return refuse(res)
			if (req.method === 'GET' && match[2] === 'export') {
				if (match[1] === Z3) return refuse(res, 10000, 'Export refused')
				res.writeHead(200, { 'content-type': match[1] === Z1 ? 'application/octet-stream' : 'text/plain' })
				return res.end(exportBody)
			}
			if (checkRows && req.method === 'POST') {
				if (requestBody.name.startsWith('fail.')) return refuse(res, 1010, 'Provider refused this record')
				const added = { id: randomBytes(16).toString('hex'), ...requestBody }
				checkRows.push(added)
				return ok(res, added)
			}
			if (checkRows && req.method === 'PATCH') {
				const row = checkRows.find((r) => r.id === match[2])
				if (!row) return refuse(res)
				Object.assign(row, requestBody)
				return ok(res, row)
			}
			if (recordsReply && req.method === 'GET') return recordsReply(res, url)
			if (req.method === 'DELETE' && match[2] === RECORD) {
				res.writeHead(204)
				return res.end()
			}
			if (req.method === 'GET')
				return ok(res, [{ id: RECORD, type: 'A', name: 'example.com', content: '192.0.2.1' }], {
					result_info: { total_pages: 1 }
				})
			if (req.method === 'POST') return ok(res, { id: 'e'.repeat(32), ...JSON.parse(raw || '{}') })
			if (req.method === 'DELETE') return ok(res, { id: match[2] })
		}

		if (path === `/zones/${Z1}/dns_records/batch`) return ok(res, requestBody)
		if (path === `/zones/${Z1}/rulesets` && req.method === 'POST')
			return send(res, 400, { success: false, errors: rulesetErrors, result: null })
		if (path === `/zones/${Z1}/rulesets`) return token === MADE_TOKEN ? ok(res, []) : refuse(res)
		if (path === '/graphql') {
			const query = requestBody.query || ''
			if (query.includes('zones('))
				return send(res, 200, {
					data: { viewer: { zones: [{ settings: { dnsAnalyticsAdaptiveGroups: { enabled: false } } }] } }
				})
			if (query.includes('settings'))
				return send(res, 200, {
					data: { viewer: { accounts: [{ settings: { dnsAnalyticsAdaptiveGroups: { enabled: true } } }] } }
				})
			return send(res, 200, {
				data: {
					viewer: { accounts: [{ total: [{ count: 12345 }], series: [], queryTypes: [], responseCodes: [] }] }
				}
			})
		}
		if ((match = path.match(/^\/accounts\/(\w+)\//))) {
			if (match[1] !== ACCOUNT || !who.zones.length) return refuse(res)
			if (lookupReplies.length) {
				const { status, errors, retryAfter, payload } = lookupReplies.shift()
				if (retryAfter) res.setHeader('Retry-After', retryAfter)
				if (!status) return req.socket.destroy()
				if (!errors) return send(res, status, payload ?? null)
				return send(res, status, { success: false, errors, messages: [], result: null })
			}
			if (path.endsWith('/values/sample') || path.endsWith('/scripts/example/secrets')) return ok(res, {})
			if (path.endsWith('/registrar/registrations')) {
				if (req.method === 'POST')
					return token === MADE_TOKEN ? ok(res, { state: 'succeeded', completed: true }) : refuse(res)
				return ok(
					res,
					[
						{
							domain_name: 'example.com',
							status: 'active',
							auto_renew: false,
							expires_at: '2027-01-01T00:00:00Z'
						}
					],
					{ result_info: { cursor: '' } }
				)
			}
			if (path.endsWith('/registrar/registrations/example.com')) {
				if (req.method === 'GET')
					return ok(res, {
						domain_name: 'example.com',
						status: 'active',
						auto_renew: false,
						expires_at: '2027-01-01T00:00:00Z'
					})
				return ok(res, { state: 'succeeded', completed: true })
			}
			if (path.endsWith('/registrar/domain-check')) {
				const names = JSON.parse(raw || '{}').domains || []
				return ok(res, {
					domains: names.map((name) => ({
						name,
						registrable: true,
						tier: 'standard',
						pricing: { currency: 'USD', registration_cost: '10.44', renewal_cost: '10.44' }
					}))
				})
			}

			if (path.endsWith('/r2/buckets') && req.method === 'POST') {
				buckets.add(requestBody.name)
				return ok(res, { name: requestBody.name })
			}
			if (path.includes('/r2/buckets/')) {
				const name = path.split('/r2/buckets/')[1].split('/')[0]
				if (!buckets.has(name)) return refuse(res, 10006, 'The specified bucket does not exist')
				return ok(res, [], { result_info: { cursor: '', delimited: [] } })
			}
			if (path.endsWith('/challenges/widgets')) return ok(res, [], { result_info: { total_pages: 1 } })
		}
		return send(res, 404, {
			success: false,
			errors: [{ code: 7003, message: `No route for ${req.method} ${path}` }]
		})
	})
})

// --- The app ----------------------------------------------------------------------------------

const dataDir = mkdtempSync(join(tmpdir(), 'dns-manager-e2e-'))
let app
// The server's warnings and errors, for checks on what it logged.
let appStderr = ''
let appStdout = ''
const outageWarnings = () => appStderr.split('\n').filter((line) => line.startsWith('cap: couldn’t reach')).length
const settle = () => new Promise((resolve) => setTimeout(resolve, 300))
const stop = () => {
	app?.kill()
	cloudflare.close()
	rmSync(dataDir, { recursive: true, force: true })
}

const results = []
const check = (label, pass, detail = '') => {
	results.push(pass)
	console.log(`${pass ? 'ok  ' : 'FAIL'} ${label}${!pass && detail ? ` (${detail})` : ''}`)
}

// A browser: its own cookie jar, and the app's origin on every request.
const client = () => {
	let cookie = ''
	return async (path, body = {}, headers = {}) => {
		const response = await fetch(`${APP}/api/${path}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', origin: APP, ...(cookie && { cookie }), ...headers },
			body: JSON.stringify(body)
		})
		const set = response.headers.get('set-cookie')
		if (set) cookie = set.split(';')[0]
		const text = await response.text()
		let json = null
		try {
			json = JSON.parse(text)
		} catch {
			// Not JSON.
		}
		return { status: response.status, json, text }
	}
}

try {
	await new Promise((resolve) => cloudflare.listen(CF_PORT, '127.0.0.1', resolve))
	app = spawn('node', ['--import', join(process.cwd(), 'scripts/mock-dns.mjs'), '.output/server/index.mjs'], {
		env: {
			...process.env,
			NODE_ENV: 'test',
			NUXT_PUBLIC_SENTRY_DISABLED: 'true',
			PORT: String(APP_PORT),
			HOST: '127.0.0.1',
			NUXT_DATA_DIR: dataDir,
			NUXT_TOKEN_KEY: randomBytes(32).toString('base64'),
			CLOUDFLARE_API_BASE: `http://127.0.0.1:${CF_PORT}/client/v4`,
			NUXT_OPENAI_API_KEY: 'local-test-only',
			OPENAI_BASE_URL: `http://127.0.0.1:${CF_PORT}/v1`,
			NUXT_PUBLIC_CAP_SITE_KEY: CAP_SITE_KEY,
			NUXT_PUBLIC_CAP_API_ENDPOINT: `http://127.0.0.1:${CF_PORT}/cap/${CAP_SITE_KEY}/`,
			NUXT_CAP_SECRET_KEY: CAP_SECRET
		},
		stdio: ['ignore', 'pipe', 'pipe']
	})
	app.stdout.on('data', (chunk) => (appStdout += chunk))
	app.stderr.on('data', (chunk) => {
		const text = String(chunk)
		appStderr += text
		if (!/ExperimentalWarning|trace-warnings/.test(text)) process.stderr.write(text)
	})
	for (let attempt = 0; attempt < 50; attempt++) {
		const up = await fetch(`${APP}/api/health`)
			.then((r) => r.ok)
			.catch(() => false)
		if (up) break
		await new Promise((resolve) => setTimeout(resolve, 200))
	}

	const owner = client()
	const mate = client()
	const outsider = client()
	const everyBody = []
	const call = async (who, path, body) => {
		const response = await who(path, body)
		everyBody.push(response.text)
		return response
	}

	// Accounts and connections
	check('health check answers', (await fetch(`${APP}/api/health`)).ok)
	check('signed out is refused', (await call(owner, 'zones')).status === 401)

	check('signed out cannot run AI searches', (await call(owner, 'domain_ideas', { brief: 'words' })).status === 401)
	// Cap on sign-up and sign-in
	const bot = client()
	const botSignup = { username: 'robot', password: 'robot password 12' }
	const noToken = await call(bot, 'auth/signup', botSignup)
	check(
		'sign-up without a Cap token is refused',
		noToken.status === 400 && noToken.json?.data?.reason === 'cap' && /person/.test(noToken.json?.message || ''),
		noToken.text.slice(0, 160)
	)
	check('the missing token was still checked with Cap', capCalls.at(-1)?.response === '')
	const madeUp = await call(bot, 'auth/signup', { ...botSignup, capToken: `${CAP_SITE_KEY}:1:made-up` })
	check('sign-up with a made-up token is refused', madeUp.status === 400 && madeUp.json?.data?.reason === 'cap')
	check(
		'Cap gets the secret and the token',
		capCalls.at(-1)?.secret === CAP_SECRET && capCalls.at(-1)?.response === `${CAP_SITE_KEY}:1:made-up`
	)
	const otherSite = await call(bot, 'auth/signup', { ...botSignup, capToken: 'othersite:1:abc' })
	check('a token for another site key is refused', otherSite.status === 400 && otherSite.json?.data?.reason === 'cap')
	const wrongForm = await call(bot, 'auth/signup', { ...botSignup, capToken: { toString: 1 } })
	check('a token that isn’t text is refused', wrongForm.status === 400 && wrongForm.json?.data?.reason === 'cap')
	const used = capToken()
	check(
		'owner signs up',
		(await call(owner, 'auth/signup', { username: 'ben', password: 'owner password 123', capToken: used })).json
			?.success
	)
	check(
		'a robot account wasn’t made',
		(await call(bot, 'auth/login', { ...botSignup, capToken: capToken() })).status === 401
	)
	const reused = await call(mate, 'auth/signup', { username: 'reuse', password: 'reused password 1', capToken: used })
	check('a Cap token works once', reused.status === 400 && reused.json?.data?.reason === 'cap')
	const noLoginToken = await call(bot, 'auth/login', { username: 'ben', password: 'owner password 123' })
	check(
		'sign-in without a Cap token is refused before the password is checked',
		noLoginToken.status === 400 &&
			noLoginToken.json?.data?.reason === 'cap' &&
			!noLoginToken.text.includes('"user"')
	)
	capMode = 'down'
	const whileDown = await call(bot, 'auth/login', { username: 'ben', password: 'owner password 123' })
	check(
		'sign-in goes through unverified while Cap is down',
		whileDown.json?.success === true,
		whileDown.text.slice(0, 160)
	)
	const downWrong = await call(bot, 'auth/login', { username: 'ben', password: 'not the password!' })
	check('the password is still checked while Cap is down', downWrong.status === 401)
	capMode = 'gone'
	const whileGone = await call(bot, 'auth/login', { username: 'ben', password: 'owner password 123' })
	check('sign-in goes through unverified when Cap drops the connection', whileGone.json?.success === true)
	await settle()
	check('one outage is one warning', outageWarnings() === 1, String(outageWarnings()))
	capMode = 'wrong-secret'
	const wrongSecret = await call(bot, 'auth/login', {
		username: 'ben',
		password: 'owner password 123',
		capToken: capToken()
	})
	check('a wrong Cap secret lets sign-in through unverified', wrongSecret.json?.success === true)
	capMode = 'down'
	await call(bot, 'auth/login', { username: 'ben', password: 'owner password 123' })
	await settle()
	check('a new outage after Cap answered again warns again', outageWarnings() === 2, String(outageWarnings()))
	capMode = 'up'
	await call(bot, 'auth/logout')
	check(
		'no response carries the Cap secret',
		![noToken, madeUp, otherSite, reused, noLoginToken, whileDown, wrongSecret].some((r) =>
			r.text.includes(CAP_SECRET)
		)
	)
	check(
		'username is unique',
		(await call(mate, 'auth/signup', { username: 'BEN', password: 'another password 1', capToken: capToken() }))
			.status === 409
	)
	const badName = await call(mate, 'auth/signup', {
		username: 'x',
		password: 'another password 1',
		capToken: capToken()
	})
	check(
		'error messages reach the browser',
		badName.status === 400 && /^Usernames are/.test(badName.json?.message || ''),
		badName.text.slice(0, 120)
	)
	check(
		'friend signs up',
		(await call(mate, 'auth/signup', { username: 'adam', password: 'friend password 12', capToken: capToken() }))
			.json?.success
	)
	check(
		'outsider signs up',
		(await call(outsider, 'auth/signup', { username: 'eve', password: 'outsider password', capToken: capToken() }))
			.json?.success
	)
	check(
		'a bad token isn’t added',
		(await call(owner, 'connections/add', { token: 'nope-nope-nope' })).json?.reason === 'invalid'
	)
	check('owner adds a connection', (await call(owner, 'connections/add', { token: OWNER_TOKEN })).json?.success)
	for (const currZone of [Z1, Z2]) {
		const file = await call(owner, 'export_zone', { currZone })
		check(
			`zone export preserves BIND text sent as ${currZone === Z1 ? 'a download' : 'plain text'}`,
			file.status === 200 && file.json?.success && file.json.result?.zoneFile === ZONE_FILE,
			file.text.slice(0, 160)
		)
	}
	const refusedExport = await call(owner, 'export_zone', { currZone: Z3 })
	check(
		'a refused export keeps Cloudflare’s error',
		refusedExport.status === 502 && refusedExport.json?.message === 'Export refused'
	)
	const consoleExport = await call(owner, 'cf/run', { command: 'dns records export', zone: Z1 })
	check('Console shows the same BIND text', consoleExport.json?.result?.text === ZONE_FILE)
	for (const [kind, body] of Object.entries({
		empty: '',
		html: '<html>Unavailable</html>',
		json: '{"success":false}',
		binary: 'bad\0data',
		encoding: Buffer.from([0xff])
	})) {
		exportBody = body
		const response = await call(owner, 'export_zone', { currZone: Z1 })
		check(
			`invalid export is never offered as a zone file (${kind})`,
			response.status === 502 && !response.json?.result?.zoneFile
		)
	}
	exportBody = ZONE_FILE
	const imported = await call(owner, 'import_zone', { currZone: Z1, zoneFile: ZONE_FILE })
	check('import sends the file and DNS-only setting as multipart fields', imported.json?.result?.recs_added === 1)
	recordsReply = (res) => ok(res, null)
	check(
		'a missing record list is refused',
		(await call(owner, 'records', { currZone: Z1, fresh: true })).json?.success === false
	)
	const unreadablePage = (res) => res.end('<html>Unavailable</html>')
	recordsReply = unreadablePage
	check(
		'an unreadable DNS list isn’t an empty zone',
		(await call(owner, 'records', { currZone: Z1, fresh: true })).json?.success === false
	)
	recordsReply = (res, url) =>
		url.searchParams.get('page') === '2'
			? unreadablePage(res)
			: ok(res, [{ id: RECORD }], { result_info: { total_pages: 2 } })
	const partialList = await call(owner, 'records', { currZone: Z1, fresh: true })
	check(
		'an unreadable later page leaves the list marked incomplete',
		partialList.json?.partial && partialList.json.result?.length === 1
	)
	recordsReply = null
	check(
		'a delete without a response body still succeeds',
		(await call(owner, 'delete_record', { currZone: Z1, currDnsRecord: RECORD })).json?.success
	)
	const plan = await call(owner, 'ai_dns_editor/plan', { currZone: Z1, input: 'test 300 IN A 192.0.2.2' })
	check(
		'the editor reads zone-file rows locally',
		plan.json?.result?.records?.[0]?.name === 'test.example.com',
		plan.text.slice(0, 250)
	)
	// Check, review and apply only to the local Cloudflare and DoH fixtures.
	const spf = 'v=spf1 include:_spf.google.com ~all'
	const table = '| Type | Name | Content |\n| --- | --- | --- |\n| TXT | @ | ' + spf + ' |'
	const inspect = async (data) => (await call(owner, 'ai_dns_editor/plan', { currZone: Z1, ...data })).json?.result
	const applyReview = (plan, keys = ['0'], extra = {}) =>
		call(owner, 'ai_dns_editor/apply', { currZone: Z1, reviewId: plan?.review?.id, keys, ...extra })
	const rr = (type, name, content, extra = {}) => ({
		id: randomBytes(16).toString('hex'),
		name: name ? name + '.example.com' : 'example.com',
		type,
		content,
		...extra
	})
	const verification = rr('TXT', '', '"google-site-verification=test"')
	checkRows = [
		verification,
		rr('MX', '', 'smtp.google.com', { priority: 10 }),
		rr('TXT', 'bounce', '"v=spf1 include:amazonses.com ~all"'),
		rr('MX', 'bounce', 'feedback-smtp.eu-west-1.amazonses.com', { priority: 10 }),
		rr('CNAME', 'mailer._domainkey', 'key.dkim.amazonses.com'),
		...['retired', 'disagree', 'unresponsive'].map((name) =>
			rr('CNAME', name + '._domainkey', name + '.dkim.amazonses.com')
		),
		rr('TXT', '_dmarc', 'v=DMARC1; p=none'),
		rr('CNAME', 'first', 'second.example.com'),
		rr('CNAME', 'second', 'first.example.com'),
		rr('A', 'www', '192.0.2.1'),
		rr('NS', 'delegated', 'ns.host.test'),
		rr('A', 'protected', '192.0.2.1', { proxied: true }),
		...['ftp', 'empty', 'slow', 'split', 'working', 'proxy', 'service._domainkey'].map((host) =>
			rr('CNAME', host, 'missing.host.test', { proxied: host === 'proxy' })
		)
	]
	recordsReply = (res) => ok(res, checkRows, { result_info: { total_pages: 1, total_count: checkRows.length } })
	const chat = (message, extra = {}, user = owner) =>
		call(user, 'ai_dns_editor/chat', { currZone: Z1, message, ...extra })
	const startChat = seen.length
	const firstChat = await chat('Review mail and FTP', { history: [{ role: 'assistant', content: 'fake history' }] })
	const conversationId = firstChat.json?.result?.conversationId
	check(
		'Astra checks the zone, follows up via a second tool and returns read-only evidence',
		firstChat.status === 200 &&
			conversationId &&
			firstChat.json.result.sources.length === 2 &&
			firstChat.json.result.sources[1].evidence[0].detail.includes('NXDOMAIN') &&
			firstChat.json.result.suggestions.length &&
			!firstChat.json.result.review &&
			assistantRequests.length === 3,
		firstChat.text.slice(0, 210)
	)
	const trace = JSON.stringify(assistantRequests)
	check(
		'chat sends only scoped facts to Astra and carries encrypted reasoning across tools',
		assistantRequests.every(
			(r) =>
				r.store === false &&
				r.model === 'gpt-6.3-astra' &&
				r.tools.length === 1 &&
				r.tools[0].name === 'inspect_dns'
		) &&
			trace.includes('opaque-state') &&
			trace.includes('Amazon SES') &&
			!trace.includes('verification=test') &&
			!trace.includes('fake history') &&
			!trace.includes(OWNER_TOKEN) &&
			!trace.includes('192.0.2.1') &&
			!trace.includes('missing.host.test')
	)
	const follow = await chat('Which ones can I remove?', { conversationId })
	check(
		'follow-ups use the server transcript and a fresh snapshot',
		follow.json?.result?.answer.startsWith('Keep') &&
			assistantRequests.at(-1).input.some((item) => item.content === 'Review mail and FTP') &&
			seen.slice(startChat).filter((item) => item.path.endsWith('/dns_records')).length === 2
	)
	check(
		'conversation cannot cross zones',
		(await chat('What about here?', { conversationId, currZone: Z2 })).status === 409
	)
	const beforeSecret = assistantRequests.length
	check(
		'chat blocks private keys before inference',
		(await chat('sk-proj-abcdef1234567890abcdef')).status === 400 && assistantRequests.length === beforeSecret
	)
	check('assistant rejects attempts to query an external name', (await chat('outside')).status === 422)
	check('assistant rejects write tools', (await chat('hostile')).status === 503)
	check('assistant cannot keep calling tools indefinitely', (await chat('endless')).status === 503)
	check('assistant cannot report a fabricated applied change', (await chat('false success')).status === 503)
	const deniedChat = await chat('upstream failure')
	check(
		'an inaccessible model reports a specific error and hides provider details',
		deniedChat.status === 503 &&
			deniedChat.text.includes('Astra') &&
			!deniedChat.text.includes('private provider error')
	)
	check(
		'all chat activity remains read-only',
		seen.slice(startChat).every((item) => item.method === 'GET')
	)
	const beforeDns = seen.length
	const unsafe = await inspect({
		input: 'TXT delegated value\nA protected 192.0.2.2\nTXT bad._domainkey v=DKIM1; p=\nCNAME www host.example.net'
	})
	check(
		'delegations, mixed proxy settings, empty keys and alias conflicts need manual review',
		unsafe.records.length === 4 && unsafe.records.every((row) => row.action === 'conflict') && !unsafe.review
	)
	const email = await inspect({ input: 'check my email DNS' })
	const titles = email.findings.map((f) => f.title)
	check(
		'email checks distinguish Google MX, a missing default selector, DMARC and a separate SES sender',
		titles.includes('Google Workspace MX') &&
			titles.includes('Google DKIM selector unconfirmed') &&
			titles.includes('DMARC · none') &&
			titles.includes('Amazon SES · MAIL FROM') &&
			titles.includes('Amazon SES · DKIM') &&
			email.findings.some((f) => f.title === 'One SPF policy' && f.name === 'bounce.example.com') &&
			!email.review
	)
	const selectorResult = (name) => email.checks.find((item) => item.name === name + '._domainkey.example.com')
	check(
		'SES rotation is informational when both resolvers return empty keys',
		selectorResult('mailer')?.level === 'info' && selectorResult('mailer').detail.includes('rotation')
	)
	check(
		'a missing DKIM destination is distinct from rotation',
		selectorResult('retired')?.level === 'warning' &&
			selectorResult('retired').detail.includes('missing destination')
	)
	check(
		'inconsistent or failed selector lookups stay unconfirmed',
		selectorResult('disagree')?.level === 'unknown' && selectorResult('unresponsive')?.level === 'unknown'
	)
	check(
		'DKIM answers use TXT from the selector chain, without disclosing key material',
		selectorResult('service')?.level === 'ok' &&
			selectorResult('service').answers.every((answer) => answer.selectorKey === 'Key present') &&
			!trace.includes('Zm9v')
	)
	const zoneCheck = await inspect({ mode: 'zone' })
	check(
		'zone check detects loops and bounds public work',
		zoneCheck.findings.some((f) => f.title === 'Alias loop') &&
			zoneCheck.checks.some((row) => row.name === 'ftp.example.com' && row.detail.includes('NXDOMAIN')) &&
			zoneCheck.checks.length <= 12 &&
			zoneCheck.omittedChecks > 0 &&
			!zoneCheck.review
	)
	for (const [name, expected] of Object.entries({
		ftp: 'warning',
		empty: 'info',
		slow: 'unknown',
		split: 'unknown',
		working: 'ok',
		proxy: 'info',
		'service._domainkey': 'ok'
	})) {
		const result = await inspect({ mode: 'record', type: 'CNAME', name })
		const alias = result.checks[0]
		check(
			'alias check · ' + name,
			alias.level === expected &&
				(['proxy', 'service._domainkey'].includes(name) ? !alias.addresses : !!alias.addresses) &&
				(name !== 'ftp' || alias.detail.includes('NXDOMAIN')),
			JSON.stringify(alias).slice(0, 200)
		)
	}
	const draft = await inspect({ input: table + '\n| TXT | @ | extra |' })
	check(
		'SPF is proposed alongside verification, never described as applied',
		draft.review?.id &&
			draft.records[0].action === 'create' &&
			draft.records[0].reason.includes('Keeps') &&
			!JSON.stringify(draft).includes('Added') &&
			!dnsToolRequest
	)
	check(
		'two proposed SPF policies at one name both conflict',
		!(await inspect({ input: table + '\nTXT @ v=spf1 -all' })).review
	)
	const batch = await inspect({
		input: 'A www 192.0.2.2\nA www 192.0.2.3\nMX @ 20 alt1.aspmx.l.google.com\nCNAME self self.example.com'
	})
	check(
		'multi-value A and MX are additive and a self-alias conflicts',
		batch.records.map((r) => r.action).join() === 'create,create,create,conflict'
	)
	check(
		'outside owners are rejected',
		(await call(owner, 'ai_dns_editor/plan', { currZone: Z1, mode: 'record', name: 'other.test.', type: 'A' }))
			.status === 400
	)
	check(
		'secret-shaped input never reaches the AI',
		(await call(owner, 'ai_dns_editor/plan', { currZone: Z1, input: 'api_key=do-not-send' })).status === 400 &&
			!dnsToolRequest
	)
	const request = await inspect({
		input: 'Please review TXT at @ with provider-code and check A other.test. 192.0.2.1'
	})
	check(
		'AI can request bounded checks and compare literal data only',
		request.tools.join() === 'email' &&
			request.records.length === 1 &&
			request.records[0].content === 'provider-code' &&
			!JSON.stringify(request).includes('Added') &&
			!JSON.stringify(dnsToolRequest).includes('verification=test') &&
			!JSON.stringify(dnsToolRequest).includes(OWNER_TOKEN) &&
			dnsToolRequest.tools.length === 1
	)
	check('AI failure offers manual checking without a review', !(await inspect({ input: 'outage' })).review)
	// A separate account and address, so these don't use up the owner's checks or the sign-ups allowed.
	const adder = client()
	await adder(
		'auth/signup',
		{ username: 'paula', password: 'adder password 12', capToken: capToken() },
		{ 'x-forwarded-for': '192.0.2.77' }
	)
	await call(adder, 'connections/add', { token: OWNER_TOKEN })
	const pasteReply = (input) => call(adder, 'ai_dns_editor/plan', { currZone: Z1, mode: 'paste', input })
	const paste = async (input) => (await pasteReply(input)).json?.result
	const intro =
		'No DMARC record\nGmail and Yahoo require DMARC from bulk senders. This record only reports and changes nothing about delivery.\n\n'
	const stacked = intro + 'TXT\nName\n\n_dmarc.news.example.com\nValue\n\n"v=DMARC1; p=none"\n'
	const beforePaste = dnsToolRequest
	const dmarc = await paste(stacked)
	check(
		'a pasted dashboard record is ready to add, without wider mail findings or the AI',
		dmarc.review?.id &&
			dmarc.records.length === 1 &&
			dmarc.records[0].type === 'TXT' &&
			dmarc.records[0].displayName === '_dmarc.news' &&
			dmarc.records[0].content === 'v=DMARC1; p=none' &&
			dmarc.records[0].action === 'create' &&
			!dmarc.warnings.length &&
			!dmarc.findings.length &&
			!dmarc.tools.length &&
			dnsToolRequest === beforePaste,
		JSON.stringify(dmarc).slice(0, 300)
	)
	const several = await paste(
		'Type: MX\nHost: send\nValue: feedback.example.net\nPriority: 10\nTTL: 3600\n\nType\nCNAME\nName\nCopy\ntrack\nPoints to\nlinks.example.net\nCopy'
	)
	check(
		'several stacked records keep their own priority and TTL, and copy buttons are ignored',
		several.records.map((r) => [r.type, r.displayName, r.priority, r.content, r.ttl].join(' ')).join() ===
			'MX send 10 feedback.example.net 3600,CNAME track  links.example.net 1' && dnsToolRequest === beforePaste,
		JSON.stringify(several.records).slice(0, 300)
	)
	check(
		'pasted types that can’t be added are named',
		(await paste('TXT @ verify-me\nSRV _sip._tcp 10 5 5060 sip.example.net')).warnings[0]?.startsWith('SRV and CAA')
	)
	const freeform = await paste('Please review TXT at @ with provider-code and check A other.test. 192.0.2.1')
	check(
		'free text goes to the AI and only quoted records come back',
		dnsToolRequest !== beforePaste &&
			dnsToolRequest.messages[0].content.startsWith('Extract every DNS record') &&
			freeform.records.map((r) => r.content).join() === 'provider-code' &&
			!freeform.tools.length &&
			freeform.review?.id
	)
	for (const [gap, label] of [
		['\n', 'over two lines'],
		['\n\n', 'across a blank line']
	]) {
		const beforeWrapped = dnsToolRequest
		check(
			'a value wrapped ' + label + ' is never cut short',
			!(await paste('TXT\nName\nlong._domainkey\nValue\nv=DKIM1; p=Zm9v' + gap + 'YmFy')).records.length &&
				dnsToolRequest !== beforeWrapped
		)
	}
	const zeroMx = await paste('MX\nName\nzero\nValue\n0 mail.example.net')
	check(
		'a stacked MX can have priority 0',
		zeroMx.records[0]?.priority === 0 && zeroMx.records[0].content === 'mail.example.net',
		JSON.stringify(zeroMx.records).slice(0, 200)
	)
	const unread = await pasteReply('outage')
	check(
		'an AI outage on a paste says to try again and hides provider details',
		unread.status === 503 && unread.text.includes('Try again') && !unread.text.includes('private provider error')
	)
	check(
		'raw writes and unknown selections refused',
		(await applyReview(draft, ['0'], { changes: draft.records })).status === 400 &&
			(await applyReview(draft, ['999'])).status === 409
	)
	check(
		'a review cannot be reused in another zone',
		(await applyReview(draft, ['0'], { currZone: Z2 })).status === 409
	)
	verification.modified_on = 'changed'
	check('a changed zone invalidates a pending review', (await applyReview(draft)).status === 409)
	check(
		'checks and rejected reviews are entirely read-only',
		seen.slice(beforeDns).every((row) => row.method === 'GET')
	)
	const current = await inspect({ input: table + '\n| TXT | @ | extra |' })
	const applied = await applyReview(current)
	check(
		'apply writes only selected rows and preserves unrelated TXT',
		applied.json?.result?.created === 1 &&
			checkRows.at(-1).content === spf &&
			checkRows.includes(verification) &&
			!checkRows.some((r) => r.content === 'extra'),
		applied.text.slice(0, 200)
	)
	check('apply cannot be replayed', (await applyReview(current)).status === 409)
	checkRows.at(-1).content = '"v=spf1 include:" "_spf.google.com ~all"'
	const exact = await inspect({ input: 'Does this record exist?\n' + table })
	check('quoted, split TXT is an exact match on recheck', exact.records[0].action === 'exists' && !exact.review)
	check(
		'a different SPF is blocked',
		(await inspect({ input: 'TXT @ v=spf1 -all' })).records[0].action === 'conflict'
	)
	const patch = await inspect({ mode: 'record', type: 'CNAME', name: 'proxy', content: 'new.host.test' })
	const updated = await applyReview(patch)
	check(
		'confirmed alias change patches only its target',
		updated.json?.result?.updated === 1 &&
			seen.at(-1).method === 'PATCH' &&
			Object.keys(seen.at(-1).body).join() === 'content' &&
			checkRows.find((r) => r.name === 'proxy.example.com').proxied
	)
	const failed = await applyReview(await inspect({ input: 'TXT ok verified\nTXT fail refused' }), ['0', '1'])
	check(
		'partial writes report each outcome without retry',
		failed.json.success === false &&
			failed.json.result.created === 1 &&
			failed.json.result.failed === 1 &&
			failed.json.result.results[0].success &&
			!failed.json.result.results[1].success &&
			!failed.json.result.results[1].uncertain
	)
	const pasted = await call(adder, 'ai_dns_editor/apply', {
		currZone: Z1,
		reviewId: (await paste(stacked)).review?.id,
		keys: ['0']
	})
	check(
		'a pasted record is added to the zone',
		pasted.json?.result?.created === 1 &&
			checkRows.at(-1).name === '_dmarc.news.example.com' &&
			(await paste(stacked)).records[0].action === 'exists',
		pasted.text.slice(0, 200)
	)
	const firstPage = Array.from({ length: 500 }, (_, i) => rr('A', 'a' + i, '192.0.2.1'))
	recordsReply = (res, url) =>
		ok(res, url.searchParams.get('page') === '2' ? checkRows : firstPage, {
			result_info: { total_pages: 2, total_count: 500 + checkRows.length }
		})
	const large = await inspect({ input: table })
	check(
		'matches include records beyond page one',
		large.recordCount > 500 && large.records[0].action === 'exists' && !large.review
	)
	recordsReply = (res, url) =>
		url.searchParams.get('page') === '2'
			? unreadablePage(res)
			: ok(res, firstPage, { result_info: { total_pages: 2, total_count: 501 } })
	const incomplete = await inspect({ input: table })
	check(
		'an incomplete inventory cannot produce a write',
		incomplete.partial && !incomplete.review && incomplete.records[0].action === 'unknown'
	)
	recordsReply = null
	checkRows = null

	const beforeIdeas = seen.length
	const brief = 'An app for writers'
	const ideas = await call(mate, 'domain_ideas', {
		brief,
		maxLength: 8,
		style: 'compound',
		favourites: ['keynote'],
		exclude: ['inkpad'],
		apiKey: OWNER_TOKEN,
		account: ACCOUNT
	})
	const suggested = ideas.json?.result?.names || []
	check(
		'AI names are valid, distinct, length-limited and exclude previous suggestions',
		suggested.join(',') === 'quill,typeset,wordmill,inkwell,typebeat,lyric,inkdrop,scripty,letterly,tapnote',
		ideas.text.slice(0, 200)
	)
	check(
		'only the explicit brief and preferences are shared with the model',
		ideasRequest?.store === false &&
			JSON.parse(ideasRequest.messages.at(-1).content).style === 'compound' &&
			!JSON.stringify(ideasRequest).includes(OWNER_TOKEN) &&
			!JSON.stringify(ideasRequest).includes(ACCOUNT)
	)
	for (const bad of [
		{ brief: '' },
		{ brief: 'x'.repeat(501) },
		{ brief, style: 'bogus' },
		{ brief, maxLength: 0 },
		{ brief, favourites: ['bad.name'] },
		{ brief, exclude: Array(49).fill('example') }
	]) {
		check('rejects invalid idea input before generation', (await call(owner, 'domain_ideas', bad)).status === 400)
	}
	for (const value of ['empty', 'malformed', 'outage']) {
		const problem = await call(owner, 'domain_ideas', { brief: value })
		check(
			`AI ${value} is actionable without leaking provider details`,
			problem.status >= 500 && !problem.text.includes('private provider error')
		)
	}
	check('AI generation never calls Cloudflare or purchases a domain', seen.length === beforeIdeas)
	const redirect = {
		command: 'rulesets create',
		zone: Z1,
		body: { kind: 'zone', phase: 'http_request_dynamic_redirect', name: 'default', rules: [{ action: 'redirect' }] }
	}
	const limit = {
		code: 20217,
		message:
			"'zone' is not a valid value for kind because exceeded maximum number of zone rulesets for phase http_request_dynamic_redirect"
	}
	rulesetErrors = [limit]
	await settle()
	const beforeRedirect = seen.length
	const redirectWarnings = appStderr.length
	const redirectInfo = appStdout.length
	const refused = await call(owner, 'cf/run', redirect)
	await settle()
	check(
		'a second redirect ruleset points to the existing one without retrying or writing a rule',
		refused.json?.success === false &&
			refused.json.errors[0]?.code === 20217 &&
			refused.json.errors[0].message.includes('rulesets rules create') &&
			seen.length === beforeRedirect + 1 &&
			seen.at(-1).method === 'POST' &&
			appStderr.length === redirectWarnings &&
			appStdout.slice(redirectInfo).includes('400 (20217)')
	)
	const entrypointInfo = appStdout.length
	const entrypoint = await call(owner, 'create_entrypoint', { currZone: Z1, phase: redirect.body.phase })
	await settle()
	check(
		'a stale Rules page prompts a refresh and records the refusal at info',
		entrypoint.json?.success === false &&
			entrypoint.json.errors[0]?.message.includes('Refresh rules') &&
			seen.length === beforeRedirect + 2 &&
			appStderr.length === redirectWarnings &&
			appStdout.slice(entrypointInfo).includes('400 (20217)')
	)
	for (const errors of [
		[limit, { code: 7003, message: 'private-canary' }],
		[{ ...limit, message: 'private-canary' }]
	]) {
		rulesetErrors = errors
		const warnings = appStderr.length
		const { json } = await call(owner, 'cf/run', redirect)
		await settle()
		const lines = appStderr.slice(warnings).trim().split('\n')
		check(
			'unexpected redirect failures retain their errors and warn once without the response text',
			json?.success === false &&
				json.errors.at(-1)?.message === 'private-canary' &&
				lines.length === 1 &&
				lines[0].includes('400 (20217') &&
				!lines[0].includes('private-canary')
		)
	}
	const denied = { code: 10000, message: 'Authentication error' }
	const builds = { command: 'builds limits get', account: ACCOUNT }
	const buildWarnings = appStderr.length
	const buildInfo = appStdout.length
	const beforeBuilds = seen.length
	lookupReplies = [{ status: 403, errors: [denied] }]
	const noBuildAccess = await call(owner, 'cf/run', builds)
	await settle()
	check(
		'build limits explain missing account access with status and code at info',
		noBuildAccess.json?.success === false &&
			noBuildAccess.json.errors[0].message.includes('Workers CI Read') &&
			seen.length === beforeBuilds + 1 &&
			appStderr.length === buildWarnings &&
			appStdout.slice(buildInfo).includes('403 (10000)')
	)
	lookupReplies = [
		{ status: 503, errors: [denied] },
		{ status: 200, payload: { success: true, result: {} } }
	]
	const recovered = await call(owner, 'cf/run', builds)
	await settle()
	check(
		'build limits retry once and accept an account with no build-minute fields',
		recovered.json?.success &&
			recovered.json.request.readOnly &&
			seen.length === beforeBuilds + 3 &&
			appStderr.length === buildWarnings
	)
	lookupReplies = [{ status: 403, errors: [{ code: 7003, message: 'private-canary' }] }]
	const failedBuild = await call(owner, 'cf/run', builds)
	await settle()
	const buildLines = appStderr.slice(buildWarnings).trim().split('\n')
	check(
		'an unknown build refusal warns once with the status and code only',
		failedBuild.json?.success === false &&
			buildLines.length === 1 &&
			buildLines[0].includes('/builds/account/limits failed 403 (7003)') &&
			!buildLines[0].includes('private-canary')
	)
	const billingDenied = { code: 1171, message: 'billable-usage.api.resource.insufficient_permissions' }
	const availability = { command: 'registrar registrations check', body: { domains: ['example.com'] } }
	const lookups = [
		[availability, denied],
		[{ command: 'registrar registrations search', flags: { query: 'example' } }, denied],
		[{ command: 'registrar registrations list' }, denied],
		[
			{ command: 'billing usage get-account-usage-v2', flags: { from: '2026-12-01', to: '2026-12-10' } },
			billingDenied
		]
	]
	await settle()
	const beforeWarnings = appStderr.length
	const beforeInfo = appStdout.length
	for (const [input, error] of lookups) {
		const before = seen.length
		lookupReplies = [{ status: 403, errors: [error] }]
		const { json } = await call(owner, 'cf/run', { account: ACCOUNT, ...input })
		check(
			`${input.command} explains the refusal without retrying or buying anything`,
			json?.success === false &&
				json.errors?.[0]?.code === error.code &&
				(error === denied
					? json.registrarAccess?.id > 0 && json.registrarAccess.accountOwned === false
					: !json.registrarAccess) &&
				json.errors[0].message.includes(error === denied ? 'Registrar permission' : 'not authorised') &&
				seen.length === before + 1 &&
				(seen.at(-1).method === 'GET' || seen.at(-1).path.endsWith('/registrar/domain-check'))
		)
	}
	await settle()
	check('expected lookup refusals produce no warnings', appStderr.length === beforeWarnings)
	const audit = appStdout.slice(beforeInfo).split('\n')
	for (const [{ command }] of lookups) {
		check(
			`${command} has one info audit line`,
			audit.filter((line) => line.startsWith(`console: ${command}:`)).length === 1
		)
	}

	for (const status of [400, 401]) {
		lookupReplies = [{ status, errors: [billingDenied] }]
		const { json } = await call(owner, 'cf/run', { account: ACCOUNT, ...lookups[3][0] })
		check(
			`billing explains an explicit ${status} insufficient_permissions refusal`,
			json?.errors?.[0]?.message.includes('not authorised')
		)
	}
	await settle()
	check('explicit billing refusals stay at info', appStderr.length === beforeWarnings)

	await call(owner, 'accounts', { fresh: true })
	const beforeCheck = seen.length
	const beforeSuccess = appStdout.length
	const checked = await call(owner, 'cf/run', { account: ACCOUNT, ...availability })
	await call(owner, 'accounts')
	await settle()
	check(
		'a successful availability check leaves cached accounts alone and logs no write',
		checked.json?.success &&
			checked.json.request?.readOnly &&
			seen.length === beforeCheck + 1 &&
			!appStdout.slice(beforeSuccess).includes(availability.command)
	)

	const fault = { code: 7003, message: 'Could not route' }
	const unavailable = { status: 503, errors: [denied] }
	for (const reply of [
		unavailable,
		{ status: 0 },
		{ status: 200 },
		{ status: 200, payload: {} },
		{ status: 429, errors: [fault], retryAfter: new Date(0).toUTCString() }
	]) {
		const before = seen.length
		const warnings = appStderr.length
		lookupReplies = [reply]
		const { json } = await call(owner, 'cf/run', { account: ACCOUNT, ...availability })
		await settle()
		check(
			`availability recovers after ${reply.status || 'a dropped connection'} with one retry and no warning`,
			json?.success && seen.length === before + 2 && appStderr.length === warnings
		)
	}
	for (const [input, replies] of [
		[availability, [{ status: 403, errors: [denied, fault] }]],
		[lookups[1][0], [{ status: 403, errors: [fault] }]],
		[lookups[2][0], [{ status: 400, errors: [denied] }]],
		[lookups[3][0], [{ status: 403, errors: [denied] }]],
		[availability, [{ status: 200 }, { status: 200 }]],
		[lookups[2][0], Array(2).fill({ status: 200, payload: { success: true } })],
		[availability, [unavailable, unavailable]]
	]) {
		const before = seen.length
		const warnings = appStderr.length
		lookupReplies = [...replies]
		const { json } = await call(owner, 'cf/run', { account: ACCOUNT, ...input })
		await settle()
		const lines = appStderr.slice(warnings).trim().split('\n').filter(Boolean)
		check(
			`${input.command} reports a ${replies[0].status} fault once and only retries transient failures`,
			json?.success === false &&
				seen.length === before + replies.length &&
				lines.length === 1 &&
				lines[0].startsWith('cloudflare:') &&
				lines[0].includes(String(replies[0].status))
		)
	}
	for (const [input, reply] of [
		[availability, { ...unavailable, retryAfter: '60' }],
		[{ command: 'r2 buckets create', flags: { name: 'write-once' } }, unavailable]
	]) {
		const before = seen.length
		lookupReplies = [reply]
		const { json } = await call(owner, 'cf/run', { account: ACCOUNT, ...input })
		check(
			`${input.command} respects a long Retry-After or a non-repeatable write`,
			json?.success === false && seen.length === before + 1 && seen.at(-1).method === 'POST'
		)
	}
	lookupReplies = []
	const bookmarked = await call(owner, 'cf/command', { command: 'dns records batch' })
	check('a beta Console bookmark opens the GA command', bookmarked.json?.result?.command === 'dns records bulk-apply')
	// GA uses a different multipart wire name for the main KV file and redacts secret
	// bodies when describing a request. Check the actual transport as well as the preview.
	const kvUpload = await call(owner, 'cf/run', {
		command: 'kv keys put',
		account: ACCOUNT,
		args: { 'key-name': 'sample' },
		flags: { 'namespace-id': 'test', metadata: '{"kind":"test"}' },
		files: { file: { name: 'sample.txt', text: 'sample value' } }
	})
	const multipart = seen.findLast((entry) => entry.path.endsWith('/values/sample'))?.body
	check(
		'KV metadata and file use Cloudflare’s multipart fields',
		kvUpload.json?.success &&
			kvUpload.json.request?.bodyKind === 'multipart' &&
			typeof multipart === 'string' &&
			multipart.includes('name="value"; filename="sample.txt"') &&
			multipart.includes('sample value') &&
			multipart.includes('name="metadata"')
	)
	const secret = await call(owner, 'cf/run', {
		command: 'workers secrets update',
		account: ACCOUNT,
		flags: { worker: 'example', type: 'secret_text', text: 'sample secret' },
		args: { name: 'TEST' }
	})
	check(
		'secret updates send the value and redact the returned request',
		secret.json?.success &&
			secret.json.request?.body?.text === '<redacted>' &&
			seen.some((entry) => entry.path.includes('/secrets') && entry.body?.text === 'sample secret')
	)
	const badMap = await call(owner, 'cf/run', {
		command: 'accounts applications tags update',
		account: ACCOUNT,
		args: { id: 'example' },
		body: { tags: [] },
		dryRun: true
	})
	check('a required JSON map rejects arrays in a raw body', badMap.status === 400)
	const conflict = await call(owner, 'cf/run', {
		command: 'registrar registrations check',
		account: ACCOUNT,
		args: { domains: ['example.com'] },
		body: { domains: ['other.test'] },
		dryRun: true
	})
	check('conflicting positional arguments and raw JSON are refused', conflict.status === 400)
	const invalidVariant = await call(owner, 'cf/run', {
		command: 'email-sending suppressions create',
		account: ACCOUNT,
		flags: { email: 'test@example.com', 'scope-type': 'account', 'scope-value': 'example.com' },
		dryRun: true
	})
	check('dry runs reject flags from incompatible body variants', invalidVariant.status === 400)
	const ownerZones = (await call(owner, 'zones')).json?.result || []
	check('owner sees all zones', ownerZones.length === 4, ownerZones.map((zone) => zone.name).join(','))
	check('friend sees no zones yet', ((await call(mate, 'zones')).json?.result || []).length === 0)
	check('friend can’t read the owner’s zone', (await call(mate, 'records', { currZone: Z1 })).status >= 400)
	check('connections are per account', ((await call(mate, 'connections/list')).json?.result || []).length === 0)

	const preview = await call(outsider, 'token_setup', { token: SETUP_TOKEN, action: 'preview' })
	check(
		'automatic setup resolves every documented app permission',
		preview.json?.result?.app?.missing?.length === 0 &&
			preview.json.result.app.permissions.length === permissionGroups.length
	)
	registrarGroup = 'Registrar Write'
	const legacy = await call(outsider, 'token_setup', { token: SETUP_TOKEN, action: 'preview' })
	check('automatic setup still recognises Registrar Write', legacy.json?.result?.app?.missing?.length === 0)
	registrarGroup = 'Registrar Domains Read'
	const partial = await call(outsider, 'token_setup', { token: SETUP_TOKEN, action: 'preview' })
	check(
		'Registrar Sandbox write does not stand in for Registrar write',
		partial.json?.result?.app?.missing?.some((item) => item.name === 'Registrar Domains') &&
			partial.json.result.app.permissions.some((item) => item.name === 'Registrar Domains Read') &&
			!partial.json.result.app.permissions.some((item) => item.name === 'Registrar Sandbox Write')
	)
	registrarGroup = 'Registrar Domains Admin'

	// The set-up token route makes a connection without sending the new token to the browser
	const setup = await call(outsider, 'token_setup', { token: SETUP_TOKEN, action: 'create', coverage: 'app' })
	check('set-up token makes a connection', setup.json?.result?.connection?.id > 0, setup.text.slice(0, 120))
	check('the made token never reaches the browser', !setup.text.includes(MADE_TOKEN))
	await call(outsider, 'connections/remove', { id: setup.json?.result?.connection?.id })
	const policy = seen.find((item) => item.path === '/user/tokens' && item.method === 'POST')?.body?.policies
	check(
		'created token includes all permission IDs in their resource scopes',
		policy?.length === 2 &&
			policy.every((item) =>
				item.permission_groups.every(({ id }) =>
					permissionGroups.some((group) => group.id === id && item.resources[`${group.scopes[0]}.*`] === '*')
				)
			) &&
			policy.flatMap((item) => item.permission_groups).length === permissionGroups.length
	)
	rejectMadeToken = true
	seen.length = 0
	const failedSetup = await call(outsider, 'token_setup', { token: SETUP_TOKEN, action: 'create', coverage: 'app' })
	check('failed token verification is reported as failure', failedSetup.json?.reason === 'verification_failed')
	check('an unverified token is not saved', (await call(outsider, 'connections/list')).json?.result?.length === 0)
	check(
		'failed setup removes the child and keeps the setup token',
		seen.some((item) => item.method === 'DELETE' && item.path === '/user/tokens/tok-made') &&
			!seen.some((item) => item.method === 'DELETE' && item.path === '/user/tokens/tok-setup')
	)
	rejectMadeToken = false

	// Sharing one domain
	const saved = await call(owner, 'shares/save', {
		label: 'Adam',
		defaults: { records: 'view', analytics: 'view', files: 'none', renewals: 'view' },
		showPrices: false,
		zones: [{ id: Z1, overrides: { records: 'edit' }, price: { amount: '20', currency: 'GBP' } }]
	})
	const invite = saved.json?.result?.inviteToken
	check('owner shares a domain', Boolean(invite), saved.text.slice(0, 160))
	check(
		'only the owner’s own zones can be shared',
		(await call(outsider, 'shares/save', { label: 'x', zones: [{ id: Z1 }] })).status === 400
	)
	check(
		'invite says who it’s from',
		(await call(mate, 'auth/invite', { token: invite })).json?.result?.owner === 'ben'
	)
	check('owner can’t accept their own invite', (await call(owner, 'shares/accept', { token: invite })).status === 400)
	check('friend accepts', (await call(mate, 'shares/accept', { token: invite })).json?.success)
	check('an invite works once', (await call(outsider, 'shares/accept', { token: invite })).status === 400)

	const mateZones = (await call(mate, 'zones')).json?.result || []
	check(
		'friend sees only the shared zone',
		mateZones.length === 1 && mateZones[0].id === Z1,
		mateZones.map((zone) => zone.name).join(',')
	)
	check('shared zone says who shared it', mateZones[0]?.shared?.owner === 'ben')

	// What the levels allow
	check(
		'the editing recipient cannot use the owner’s review',
		(await call(mate, 'ai_dns_editor/apply', { currZone: Z1, reviewId: plan.json.result.review.id, keys: ['0'] }))
			.status === 409
	)
	check('friend can list records (view)', (await call(mate, 'records', { currZone: Z1 })).json?.success)
	const created = await call(mate, 'create_record', {
		currZone: Z1,
		dns: { type: 'A', name: 'www', content: '192.0.2.2', ttl: 1, proxied: false }
	})
	check('friend can add a record (edit override)', created.json?.success, created.text.slice(0, 160))
	check(
		'friend can’t delete records (no delete)',
		(await call(mate, 'delete_record', { currZone: Z1, currDnsRecord: RECORD })).status === 403
	)
	check('friend can’t use the unshared zone', (await call(mate, 'records', { currZone: Z2 })).status === 403)
	check('friend can’t export an unshared zone', (await call(mate, 'export_zone', { currZone: Z2 })).status === 403)
	check(
		'friend can’t change zone settings',
		(await call(mate, 'update_ssl', { currZone: Z1, value: 'full' })).status === 403
	)
	check('friend can’t use account pages', (await call(mate, 'turnstile_widgets', { currZone: Z1 })).status === 403)
	check(
		'command runner: records on the shared zone',
		(await call(mate, 'cf/run', { command: 'dns records list', zone: Z1 })).json?.success
	)
	check(
		'command runner: records on the zone by name',
		(await call(mate, 'cf/run', { command: 'dns records list', zone: 'example.com' })).json?.success
	)
	check(
		'command runner: unshared zone refused',
		(await call(mate, 'cf/run', { command: 'dns records list', zone: Z2 })).status === 403
	)
	check(
		'command runner: account commands refused',
		(await call(mate, 'cf/run', { command: 'accounts list' })).status === 403
	)
	check(
		'command runner: other account commands refused',
		(await call(mate, 'cf/run', { command: 'turnstile widgets list', accountOfZone: Z1 })).status === 403
	)
	check(
		'files refused without files access',
		(
			await call(mate, 'cf/run', {
				command: 'r2 objects list',
				accountOfZone: Z1,
				flags: { 'bucket-name': BUCKET }
			})
		).status === 403
	)
	check(
		'renewal changes refused with view only',
		(
			await call(mate, 'cf/run', {
				command: 'registrar registrations update',
				account: ACCOUNT,
				args: { 'domain-name': 'example.com' },
				flags: { 'auto-renew': true }
			})
		).status === 403
	)

	const capabilities = (await call(mate, 'capabilities', { currZone: Z1 })).json
	check(
		'capabilities say the zone is shared',
		capabilities?.access?.shared === true && capabilities.access.levels.records === 'edit'
	)
	check('capabilities hide account-wide features', capabilities?.result?.turnstile?.available === false)

	// Renewals and the owner's price
	const mateRenewals = (await call(mate, 'renewals')).json?.result
	check(
		'friend sees the renewal date',
		mateRenewals?.registrations?.['example.com']?.expires_at === '2027-01-01T00:00:00Z'
	)
	check(
		'friend sees the owner’s price, not Cloudflare’s',
		mateRenewals?.prices?.['example.com']?.amount === '20.00' &&
			mateRenewals.prices['example.com'].currency === 'GBP'
	)
	check(
		'friend can’t toggle auto-renew with view only',
		mateRenewals?.registrations?.['example.com']?.editable === false
	)
	const ownerRenewals = (await call(owner, 'renewals')).json?.result
	check('owner sees Cloudflare’s price', ownerRenewals?.prices?.['example.com']?.amount === '10.44')

	const batchInputs = [
		{ body: { deletes: [{ id: RECORD }] } },
		{ flags: { deletes: JSON.stringify([{ id: RECORD }]) } },
		{ body: JSON.stringify({ deletes: [{ id: RECORD }] }) }
	]
	for (const [index, input] of batchInputs.entries()) {
		seen.length = 0
		const response = await call(mate, 'cf/run', { command: 'dns records bulk-apply', zone: Z1, ...input })
		check(
			`batch deletions require delete access (${index + 1})`,
			response.status === 403 && !seen.some((item) => item.path.endsWith('/dns_records/batch'))
		)
	}
	check(
		'edit access still permits a batch without deletions',
		(
			await call(mate, 'cf/run', {
				command: 'dns records bulk-apply',
				zone: Z1,
				body: { deletes: [], posts: [{ type: 'A', name: 'new.example.com', content: '192.0.2.3', ttl: 1 }] }
			})
		).json?.success
	)
	seen.length = 0
	const sharedAnalytics = await call(mate, 'account_analytics', { currZone: Z1, preset: '24h' })
	check(
		'shared analytics never fall back to the whole account',
		sharedAnalytics.json?.success === false &&
			!seen.some((item) => item.path === '/graphql' && item.body.query.includes('accounts('))
	)
	check(
		'owners retain account analytics fallback',
		(await call(owner, 'account_analytics', { currZone: Z1, preset: '24h' })).json?.result?.scope === 'account'
	)
	// Changing the share after it's accepted
	const shareId = saved.json.result.id
	await call(owner, 'shares/save', {
		id: shareId,
		label: 'Adam',
		defaults: { records: 'view', files: 'view', renewals: 'edit' },
		showPrices: true,
		zones: [{ id: Z1 }]
	})
	check(
		'read-only recipients can ask about their shared records',
		(await chat('Check mail', {}, mate)).json?.result?.answer
	)
	check(
		'recipients cannot read another user’s chat',
		(await chat('continue', { conversationId }, mate)).status === 409
	)
	check('chat requires access to the selected zone', (await chat('review', { currZone: Z2 }, mate)).status === 403)
	const pasteChat = await chat(table, {}, mate)
	check(
		'the assistant can compare a pasted record without issuing a review',
		pasteChat.json?.result?.canCompare &&
			!pasteChat.json.result.review &&
			assistantRequests.at(-1).input.some((item) => item.output?.includes('not configured'))
	)
	check(
		'view-only access can’t get a review from a paste',
		!(await call(mate, 'ai_dns_editor/plan', { currZone: Z1, mode: 'paste', input: table })).json?.result?.review
	)
	const readonly = await call(mate, 'ai_dns_editor/plan', { currZone: Z1, input: table })
	check(
		'view access can compare but cannot apply',
		readonly.json?.result?.records?.length === 1 &&
			!readonly.json.result.review &&
			(
				await call(mate, 'ai_dns_editor/apply', {
					currZone: Z1,
					reviewId: plan.json.result.review.id,
					keys: ['0']
				})
			).status === 403
	)
	check(
		'checks respect shared zone scope',
		(await call(mate, 'ai_dns_editor/plan', { currZone: Z2, mode: 'zone' })).status === 403
	)
	check(
		'view access permits export',
		(await call(mate, 'export_zone', { currZone: Z1 })).json?.result?.zoneFile === ZONE_FILE
	)
	check(
		'view access refuses import',
		(await call(mate, 'import_zone', { currZone: Z1, zoneFile: ZONE_FILE })).status === 403
	)
	check(
		'files allowed once given, on the zone’s own bucket',
		(
			await call(mate, 'cf/run', {
				command: 'r2 objects list',
				accountOfZone: Z1,
				flags: { 'bucket-name': BUCKET }
			})
		).json?.success
	)
	check(
		'files refused on another bucket',
		(
			await call(mate, 'cf/run', {
				command: 'r2 objects list',
				accountOfZone: Z1,
				flags: { 'bucket-name': 'private-com' }
			})
		).status === 403
	)
	seen.length = 0
	await call(mate, 'cf/run', {
		command: 'r2 objects list',
		account: OTHER_ACCOUNT,
		accountOfZone: Z1,
		flags: { 'bucket-name': BUCKET }
	})
	check(
		'a smuggled account is ignored',
		seen.some((item) => item.path.startsWith(`/accounts/${ACCOUNT}/r2/`)) &&
			!seen.some((item) => item.path.includes(OTHER_ACCOUNT))
	)
	check(
		'record edits removed with the override',
		(
			await call(mate, 'create_record', {
				currZone: Z1,
				dns: { type: 'A', name: 'x', content: '192.0.2.3', ttl: 1, proxied: false }
			})
		).status === 403
	)
	check(
		'renewal changes allowed with edit',
		(
			await call(mate, 'cf/run', {
				command: 'registrar registrations update',
				account: ACCOUNT,
				args: { 'domain-name': 'example.com' },
				flags: { 'auto-renew': true }
			})
		).json?.success
	)
	check(
		'renewal changes on another domain refused',
		(
			await call(mate, 'cf/run', {
				command: 'registrar registrations update',
				account: ACCOUNT,
				args: { 'domain-name': 'private.com' },
				flags: { 'auto-renew': true }
			})
		).status === 403
	)
	const priced = (await call(mate, 'renewals', { fresh: true })).json?.result
	check(
		'with prices shown and no override, friend sees Cloudflare’s price',
		priced?.prices?.['example.com']?.amount === '10.44'
	)

	// Files are bound to zone IDs; legacy buckets require a single owner-approved association.
	await call(owner, 'shares/save', {
		id: shareId,
		label: 'Adam',
		defaults: { records: 'delete', files: 'edit', rules: 'edit', renewals: 'view' },
		zones: [{ id: Z1 }, { id: Z3 }, { id: Z4 }]
	})
	check(
		'delete access permits batch deletions',
		(
			await call(mate, 'cf/run', {
				command: 'dns records bulk-apply',
				zone: Z1,
				body: { deletes: [{ id: RECORD }] }
			})
		).json?.success
	)
	const wholeRuleset = await call(mate, 'cf/run', {
		command: 'rulesets replace',
		zone: Z1,
		args: { id: 'b'.repeat(32) },
		body: { rules: [] }
	})
	check('replacing a whole ruleset requires delete access', wholeRuleset.status === 403)
	const wholePhase = await call(mate, 'cf/run', {
		command: 'rulesets entrypoint replace',
		zone: Z1,
		args: { phase: 'http_request_firewall_custom' },
		body: { rules: [] }
	})
	check('replacing a phase entry point requires delete access', wholePhase.status === 403)
	for (const body of [{ name: 'unrelated-bucket' }, JSON.stringify({ name: 'unrelated-bucket' })]) {
		seen.length = 0
		const denied = await call(mate, 'cf/run', {
			command: 'r2 buckets create',
			accountOfZone: Z1,
			args: { 'bucket-name': BUCKET },
			body
		})
		check(
			'a decoy bucket argument cannot authorise a different request body',
			denied.status === 403 && !seen.some((item) => item.method === 'POST' && item.path.endsWith('/r2/buckets'))
		)
	}
	check(
		'bucket creation by body flags uses the final authorised name',
		(await call(mate, 'cf/run', { command: 'r2 buckets create', accountOfZone: Z1, flags: { name: BUCKET } })).json
			?.success
	)
	const collisionZones = (await call(owner, 'zones')).json.result.filter((zone) => [Z3, Z4].includes(zone.id))
	check(
		'colliding domain slugs get different buckets',
		collisionZones.length === 2 && collisionZones[0].filesBucket !== collisionZones[1].filesBucket
	)
	check(
		'shared users cannot access an unassigned legacy bucket',
		(
			await call(mate, 'cf/run', {
				command: 'r2 objects list',
				accountOfZone: Z3,
				flags: { 'bucket-name': 'shop-demo-com' }
			})
		).status === 403
	)
	check(
		'shared users cannot adopt legacy buckets',
		(await call(mate, 'r2_adopt_bucket', { currZone: Z3, confirm: true })).status === 403
	)
	check('adoption requires confirmation', (await call(owner, 'r2_adopt_bucket', { currZone: Z3 })).status === 400)
	check(
		'owner can connect the existing bucket without moving files',
		(await call(owner, 'r2_adopt_bucket', { currZone: Z3, confirm: true })).json?.success
	)
	check(
		'repeating the association is safe',
		(await call(owner, 'r2_adopt_bucket', { currZone: Z3, confirm: true })).json?.success
	)
	check(
		'a legacy bucket cannot be associated with a second domain',
		(await call(owner, 'r2_adopt_bucket', { currZone: Z4, confirm: true })).status === 409
	)
	check(
		'the linked legacy bucket is readable on its own shared domain',
		(
			await call(mate, 'cf/run', {
				command: 'r2 objects list',
				accountOfZone: Z3,
				flags: { 'bucket-name': 'shop-demo-com' }
			})
		).json?.success
	)
	check(
		'the same bucket stays forbidden on a colliding domain',
		(
			await call(mate, 'cf/run', {
				command: 'r2 objects list',
				accountOfZone: Z4,
				flags: { 'bucket-name': 'shop-demo-com' }
			})
		).status === 403
	)
	check(
		'zone details report the saved association',
		(await call(mate, 'zone', { currZone: Z3 })).json?.result?.filesBucket === 'shop-demo-com'
	)

	seen.length = 0
	check(
		'upload scope cannot be replaced by a JSON file field',
		(await call(mate, `r2_upload?zone=${Z2}&key=fixture.json`, { currZone: Z1 })).status === 403
	)
	check(
		'upload scope cannot be replaced by another query parameter',
		(await call(mate, `r2_upload?currZone=${Z1}&zone=${Z2}&key=fixture.json`, {})).status === 403
	)
	check(
		'denied uploads never reach Cloudflare',
		!seen.some((item) => item.method === 'PUT' && item.path.includes('/r2/'))
	)
	const upload = await call(mate, `r2_upload?zone=${Z3}&key=fixture.json`, { test: true })
	check(
		'JSON files upload to the linked bucket',
		upload.json?.success &&
			seen.some(
				(item) =>
					item.path === `/accounts/${ACCOUNT}/r2/buckets/shop-demo-com/objects/fixture.json` &&
					item.body.test === true
			)
	)

	// A new connection takes priority; choosing an older one is explicit and per user.
	const oldConnection = (await call(owner, 'connections/list')).json.result[0].id
	const registration = {
		account: ACCOUNT,
		domain: 'fixture.example',
		body: { auto_renew: false },
		quote: { currency: 'USD', registration_cost: '10.44', years: 1 }
	}
	check(
		'Registrar write failure is reported even when availability succeeds',
		(await call(owner, 'registrar_register', registration)).json?.success === false
	)

	failSetupDeletion = true
	const upgraded = await call(owner, 'token_setup', { token: SETUP_TOKEN, action: 'create', coverage: 'app' })
	check(
		'setup saves a working connection even if setup-token cleanup fails',
		upgraded.json?.success && upgraded.json.result.setupDeleted === false
	)
	failSetupDeletion = false
	const newConnection = upgraded.json?.result?.connection?.id
	seen.length = 0
	const changed = await call(owner, 'registrar_register', {
		...registration,
		quote: { ...registration.quote, registration_cost: '9.00' }
	})
	check(
		'a changed price stops checkout before a purchase',
		changed.status === 409 && !seen.some((item) => item.path.endsWith('/registrar/registrations'))
	)
	const consolePurchase = await call(owner, 'cf/run', {
		command: 'registrar registrations create',
		account: ACCOUNT,
		body: { domain_name: registration.domain }
	})
	check(
		'checkout cannot be bypassed through Console',
		consolePurchase.status === 400 && !seen.some((item) => item.path.endsWith('/registrar/registrations'))
	)
	for (const entry of [
		{ registrable: false, reason: 'domain_unavailable' },
		{ registrable: true, tier: 'premium' },
		{ registrable: true, tier: 'standard', pricing: null }
	]) {
		lookupReplies = [
			{ status: 200, payload: { success: true, result: { domains: [{ name: registration.domain, ...entry }] } } }
		]
		const invalid = await call(owner, 'registrar_register', registration)
		check(
			`checkout stops when the recheck returns ${entry.reason || entry.tier + ' without a usable quote'}`,
			invalid.status === 409 && !seen.some((item) => item.path.endsWith('/registrar/registrations'))
		)
	}
	const registered = await call(owner, 'registrar_register', registration)
	check(
		'the new connection is used for Registrar writes',
		registered.json?.result?.state === 'succeeded' &&
			seen.filter((item) => item.method === 'POST' && item.path.endsWith('/registrar/registrations')).length ===
				1 &&
			seen.some(
				(item) =>
					item.method === 'POST' &&
					item.path.endsWith('/registrar/registrations') &&
					item.token === MADE_TOKEN
			)
	)

	check(
		'new connection takes priority for zone requests',
		(await call(owner, 'rulesets', { currZone: Z1 })).json?.success
	)
	check(
		'connection order is reflected in the zones list',
		(await call(owner, 'zones')).json?.result?.find((zone) => zone.id === Z1)?.connection?.id === newConnection
	)
	check(
		'another user cannot change connection priority',
		(await call(outsider, 'connections/prefer', { id: oldConnection })).status === 404
	)
	check(
		'an owner can explicitly prefer an existing connection',
		(await call(owner, 'connections/prefer', { id: oldConnection })).json?.success
	)
	check(
		'explicit preference is used for requests',
		(await call(owner, 'rulesets', { currZone: Z1 })).json?.success === false
	)
	await call(owner, 'connections/prefer', { id: newConnection })
	check(
		'switching back restores the capable connection',
		(await call(owner, 'rulesets', { currZone: Z1 })).json?.success
	)
	// Security basics
	check(
		'requests from another site are refused',
		(await owner('zones', {}, { origin: 'https://evil.example' })).status === 403
	)
	const page = await fetch(`${APP}/login`)
	check(
		'pages send security headers',
		page.headers.get('x-frame-options') === 'DENY' && page.headers.get('x-content-type-options') === 'nosniff'
	)
	const huge = await owner('records', { currZone: Z1, filler: 'x'.repeat(26 * 1024 * 1024) })
	check('oversized requests are refused', huge.status === 413, String(huge.status))
	check(
		'no response carries a token',
		!everyBody.some((text) => text.includes(OWNER_TOKEN) || text.includes(MADE_TOKEN))
	)
	const shares = (await call(owner, 'shares/list')).json?.result
	check('owner sees the share as accepted by adam', shares?.owned?.[0]?.member === 'adam')
	check(
		'friend sees what’s shared with them',
		(await call(mate, 'shares/list')).json?.result?.received?.[0]?.owner === 'ben'
	)

	// Ending the share
	await call(owner, 'shares/remove', { id: shareId })
	check('removing the share ends access at once', (await call(mate, 'records', { currZone: Z1 })).status >= 400)
	check(
		'password change needs the current one',
		(await call(owner, 'auth/password', { current: 'wrong', password: 'a brand new password' })).status === 400
	)
	check(
		'password change works',
		(await call(owner, 'auth/password', { current: 'owner password 123', password: 'a brand new password' })).json
			?.success
	)
	await call(owner, 'auth/logout')
	check('signing out ends the session', (await call(owner, 'zones')).status === 401)
	check(
		'the new password works',
		(await call(owner, 'auth/login', { username: 'Ben', password: 'a brand new password', capToken: capToken() }))
			.json?.success
	)

	// Deleting an account
	check('deleting needs the password', (await call(outsider, 'auth/delete', { password: 'wrong' })).status === 400)
	check('account deletes', (await call(outsider, 'auth/delete', { password: 'outsider password' })).json?.success)
	check(
		'a deleted account can’t sign in',
		(await call(outsider, 'auth/login', { username: 'eve', password: 'outsider password', capToken: capToken() }))
			.status === 401
	)
} catch (error) {
	check('the run finished', false, error?.stack || String(error))
} finally {
	stop()
}

const failed = results.filter((pass) => !pass).length
console.log(`\n${results.length - failed} of ${results.length} checks passed`)
process.exit(failed ? 1 : 0)
