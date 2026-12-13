// GlitchTip setup shared by the browser and the server: options, the secrets filter and the
// attributes every log carries. GlitchTip lists logs by `service.name` (Service) and
// `host.name` (Host), so every log names dns-editor and, on the server, the container.

export const DEFAULT_SENTRY_DSN = 'https://a7444553ec4443a990f21a5ba5ca60f7@error.cnnct.uk/14'
export const SERVICE_NAME = 'dns-editor'

export function isSentryTestRuntime(env = process.env) {
	return env.NODE_ENV === 'test' || ['true', '1'].includes(env.VITEST) || env.E2E_TEST_ORCHESTRATED === '1'
}

// The DSN is always set, so it never decides whether anything is sent: where the app runs does.
export function getSentryDsn(env = process.env, runtime = 'server') {
	const override = runtime === 'browser' ? env.NUXT_PUBLIC_SENTRY_DSN : env.SENTRY_DSN
	return String(override ?? DEFAULT_SENTRY_DSN).trim()
}

export const isOn = (value) =>
	['1', 'true', 'yes', 'on'].includes(
		String(value ?? '')
			.trim()
			.toLowerCase()
	)

// The app is deployed with Coolify, which sets these in every container it runs. Nothing else
// (npm run dev, a local build or `docker run`, the tests, a coding agent) does.
const HOSTING_SIGNALS = ['COOLIFY_FQDN', 'COOLIFY_URL', 'SOURCE_COMMIT']

export function isDeployedServer(env = process.env) {
	return HOSTING_SIGNALS.some((name) => String(env[name] ?? '').trim() !== '')
}

// Addresses that only exist on a developer's machine or network.
export function isLocalHostname(hostname) {
	const host = String(hostname ?? '')
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, '')
		.replace(/\.$/, '')
	if (!host) return true
	if (host.includes(':')) {
		// IPv6: loopback, unspecified, unique-local (fc00::/7) and link-local (fe80::/10).
		if (host === '::1' || host === '::' || /^f[cd][0-9a-f]{0,2}:/.test(host) || /^fe[89ab][0-9a-f]?:/.test(host))
			return true
		// IPv4-mapped, which URL parsing writes in hex: [::ffff:127.0.0.1] becomes [::ffff:7f00:1].
		const mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
		if (mapped) return isLocalHostname(mapped[1])
		const hex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
		if (!hex) return false
		const [high, low] = [parseInt(hex[1], 16), parseInt(hex[2], 16)]
		return isLocalHostname(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`)
	}
	const ip = host.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/)
	if (ip) {
		const [a, b] = [Number(ip[1]), Number(ip[2])]
		return (
			a === 127 ||
			a === 10 ||
			a === 0 ||
			(a === 192 && b === 168) ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 169 && b === 254)
		)
	}
	// A name with no dot is a LAN or container name, never a public site.
	if (!host.includes('.')) return true
	return /\.(?:localhost|local|test)$/.test(host)
}

export function isLocalUrl(url) {
	if (!url) return false
	try {
		return isLocalHostname(new URL(String(url)).hostname)
	} catch {
		// A path on its own says nothing about the host.
		return false
	}
}

// The server reports only from a Coolify deployment, or when SENTRY_FORCE=1 asks for it on
// purpose. SENTRY_ENVIRONMENT names the environment (preview, say); otherwise a deployment is
// production and anything else development.
export function serverSentrySettings(env = process.env) {
	const force = isOn(env.SENTRY_FORCE)
	const deployed = isDeployedServer(env)
	const test = isSentryTestRuntime(env)
	const environment =
		String(env.SENTRY_ENVIRONMENT ?? '').trim() || (test ? 'test' : deployed ? 'production' : 'development')
	return {
		dsn: getSentryDsn(env, 'server'),
		environment,
		force,
		disabled: test || isOn(env.SENTRY_DISABLED) || !(deployed || force)
	}
}

// The browser reports only when the page isn't served from a local address, or when
// NUXT_PUBLIC_SENTRY_FORCE=1 asks for it on purpose. `config` is the public runtime config.
// Headless and scripted browsers never report.
export function browserSentrySettings(
	config = {},
	hostname = globalThis.location?.hostname,
	navigatorLike = globalThis.navigator
) {
	const force = isOn(config.sentryForce)
	const local = isLocalHostname(hostname)
	return {
		dsn: String(config.sentryDsn ?? '').trim(),
		environment: String(config.sentryEnvironment ?? '').trim() || (local ? 'development' : 'production'),
		force,
		disabled: isOn(config.sentryDisabled) || (local && !force) || (!force && isAutomatedBrowser(navigatorLike))
	}
}

// Second line of defence: whatever the SDK was told, nothing from a page or request on a local
// address is sent. Only full URLs count: the server's own name (host.name, server.address) is
// a container name with no dot, and says nothing about where a request came from.
const URL_ATTRIBUTES = ['url.full', 'url', 'http.url']
const attributeValue = (value) => (value && typeof value === 'object' && 'value' in value ? value.value : value)
const hasLocalUrl = (values) =>
	URL_ATTRIBUTES.some((name) => {
		const value = attributeValue(values?.[name])
		return typeof value === 'string' && /^[a-z][a-z\d+.-]*:\/\//i.test(value) && isLocalUrl(value)
	})

function pageIsLocal() {
	const hostname = globalThis.location?.hostname
	return typeof hostname === 'string' && isLocalHostname(hostname)
}

export function isLocalEvent(event) {
	return pageIsLocal() || isLocalUrl(event?.request?.url) || hasLocalUrl(event?.contexts?.trace?.data)
}

// `requestUrl` is the URL of the request a server log was written during, if any: log lines
// carry the path, not the address the request came in on.
export function isLocalLog(log, requestUrl) {
	return pageIsLocal() || isLocalUrl(requestUrl) || hasLocalUrl(log?.attributes)
}

// Only real secrets are removed: passwords, Cloudflare and other API tokens, Authorization
// headers, cookies and session ids, invite links, one-time, MFA and recovery codes, OAuth codes
// and state, signed URL signatures, TSIG and Turnstile secrets, database bound parameters and
// card data. Everything else (usernames, zone and record names, record contents, URLs, status
// codes, error messages and stacks) is kept.
const REDACTED = '[redacted]'

// Keys are compared by their last part (`request.data.otp` → otp), lower-cased with every
// separator removed, so api-key, X-API-Key, apiKey and api_key all read as apikey.
const leafOf = (key) =>
	String(key)
		.split(/[.[\]/]/)
		.filter(Boolean)
		.pop() || ''
const normalise = (key) =>
	leafOf(key)
		.toLowerCase()
		.replace(/[^a-z0-9]/g, '')

// Always secret, whatever the value's type: an OTP can be a number.
const SECRET_NAMES = new Set([
	'authorization',
	'proxyauthorization',
	'cookie',
	'cookies',
	'setcookie',
	'password',
	'passwd',
	'pwd',
	'pass',
	'current',
	'confirm',
	'secret',
	'apikey',
	'xapikey',
	'xauthkey',
	'xauthuserservicekey',
	'token',
	'session',
	'sessionid',
	'sid',
	'dmsession',
	'signature',
	'sig',
	'xamzcredential',
	'privatekey',
	'cvc',
	'cvv',
	'otp',
	'totp',
	'hotp',
	'mfa',
	'mfacode',
	'twofactorcode',
	'2facode',
	'verificationcode',
	'onetimecode',
	'onetimepassword',
	'recoverycode',
	'recoverycodes',
	'backupcode',
	'backupcodes'
])
// Secret when a name contains one of these and holds text (tokenCount stays a number).
const SECRET_PART =
	/password|passwd|passphrase|secret|token|apikey|authkey|authorization|cookie|signature|privatekey|cardnumber|otp|recoverycode|backupcode|onetime|mfacode/
// Names ending in id, hint, count or type (cfTokenId, token_hint, tokenType) hold safe values.
const SAFE_SUFFIX = /(?:id|ids|hint|count|type)$/
// Database drivers attach the values bound to a query, which can be anything.
const BOUND_PARAMS = new Set(['parameters', 'bindings', 'binds', 'bind', 'boundparameters', 'sqlparams'])
// Only secret in a URL or `name=value` text: in objects these are Cloudflare error codes.
// Search terms also appear alone as q=... in outbound HTTP spans and breadcrumbs.
const URL_ONLY = new Set(['code', 'state', 'oauthstate', 'authcode', 'q'])

export function isSecretKey(key) {
	const name = normalise(key)
	if (!name) return false
	if (SECRET_NAMES.has(name)) return true
	return !SAFE_SUFFIX.test(name) && SECRET_PART.test(name)
}

// code and state count only as whole names (?code=), not error.code.
const isUrlSecret = (key) =>
	isSecretKey(key) ||
	URL_ONLY.has(
		String(key)
			.toLowerCase()
			.replace(/[^a-z]/g, '')
	)

// "name": "value" pairs inside text that isn't valid JSON on its own, such as a request body
// the SDK cut short: a value that runs to the end of the text has no closing quote.
const JSON_PAIR = /("([^"\\]{1,80})"\s*:\s*)("(?:[^"\\]|\\.)*(?:"|\\?$)|-?\d+)/g
// name=value in query strings, form bodies and url.query attributes, at the start or after ?&;
// Names may be percent-encoded (%6ftp is otp), so they are decoded before matching.
const QUERY_PAIR = /(^|[?&;\s])([\w.[\]%+-]{1,120})=([^&#\s"';]*)/g
const decodeName = (key) => {
	try {
		return decodeURIComponent(key.replace(/\+/g, ' '))
	} catch {
		return key
	}
}
// A secret after any label: "Error: password=hunter2", "otp: 482913", "MFA code: 123456".
// A bare token= is left to QUERY_PAIR, so prose such as "token: rejected" survives.
const TEXT_PAIR =
	/((?<![\w-])(?:pass(?:word|wd|phrase)?|pwd|secret|client[_-]?secret|api[_-]?key|x-api-key|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?id|otp|totp|(?:mfa|2fa|two[_-]?factor|verification|one[_ -]?time|recovery|backup|security)[_ -]?(?:code|password|pin)s?|private[_-]?key|signature)\b["']?\s*[=:]\s*)("[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s&,;"')}\]=:[][^\s&,;"')}\]]*)/gi
const BOUND_TEXT =
	/(\b(?:parameters|params|bindings|binds|bound parameters|with values)\s*[:=]?\s*)(\[[^\]]*\]|\{[^}]*\}|\([^)]*\))/gi
const BEARER = /\b(Bearer|Basic)\s+[\w~+/.=-]{8,}/gi
const INVITE_PATH = /(\/(?:api\/)?invite\/)[\w-]{16,}/gi
const SESSION_COOKIE = /\b(dm_session=)[^;\s"']+/gi
// Cloudflare API tokens are 40 characters of letters, digits, _ and -. Hex ids (zone, record,
// trace) never mix upper and lower case, so they are left alone.
const CF_TOKEN = /(?<![\w-])(?=[\w-]{40}(?![\w-]))(?=[\w-]*[A-Z])(?=[\w-]*[a-z])(?=[\w-]*\d)[\w-]{40}/g
// Long digit runs that pass the card checksum.
const CARD = /\b[2-6](?:[ -]?\d){12,18}\b/g

function luhn(digits) {
	let sum = 0
	for (let index = 0; index < digits.length; index++) {
		let digit = Number(digits[digits.length - 1 - index])
		if (index % 2) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2
		sum += digit
	}
	return sum % 10 === 0
}

// A string that is a JSON object or array is parsed and filtered as JSON, so an `=` inside a
// value isn't mistaken for a query string.
function scrubJsonText(value, depth, copies) {
	const text = value.trim()
	if (!/^(?:\{[\s\S]*\}|\[[\s\S]*\])$/.test(text)) return undefined
	try {
		return JSON.stringify(scrub(JSON.parse(text), depth + 1, copies))
	} catch {
		return undefined
	}
}

export function scrubString(value, depth = 0, copies = new Map()) {
	if (typeof value !== 'string' || value.length < 3) return value
	const json = depth < 12 ? scrubJsonText(value, depth, copies) : undefined
	if (json !== undefined) return json
	return value
		.replace(BEARER, `$1 ${REDACTED}`)
		.replace(JSON_PAIR, (match, prefix, key) => (isSecretKey(key) ? `${prefix}"${REDACTED}"` : match))
		.replace(QUERY_PAIR, (match, start, key, found) =>
			found && isUrlSecret(decodeName(key)) ? `${start}${key}=${REDACTED}` : match
		)
		.replace(TEXT_PAIR, `$1${REDACTED}`)
		.replace(BOUND_TEXT, `$1${REDACTED}`)
		.replace(INVITE_PATH, `$1${REDACTED}`)
		.replace(SESSION_COOKIE, `$1${REDACTED}`)
		.replace(CF_TOKEN, REDACTED)
		.replace(CARD, (match) => {
			const digits = match.replace(/\D/g, '')
			return digits.length >= 13 && luhn(digits) ? REDACTED : match
		})
}

const isPresent = (value) => value !== undefined && value !== null && value !== ''

// Walks any value, removing secret-named fields and secret-shaped text, at any depth. Returns a
// copy. Numbers under a name that only contains a secret word (token counts) are kept.
export function scrub(value, depth = 0, copies = new Map()) {
	if (typeof value === 'string') return scrubString(value, depth, copies)
	if (!value || typeof value !== 'object') return value
	if (copies.has(value)) return copies.get(value)
	if (depth > 12) return '[too deep]'
	if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value
	if (Array.isArray(value)) {
		const list = []
		copies.set(value, list)
		for (const item of value) list.push(scrub(item, depth + 1, copies))
		return list
	}
	const result = {}
	copies.set(value, result)
	for (const [key, item] of Object.entries(value)) {
		const name = normalise(key)
		if (!isPresent(item)) result[key] = item
		else if (SECRET_NAMES.has(name) || BOUND_PARAMS.has(name)) result[key] = REDACTED
		else if (name === 'params' && Array.isArray(item)) result[key] = REDACTED
		else if (isSecretKey(key) && (typeof item === 'string' || typeof item === 'object')) result[key] = REDACTED
		else result[key] = scrub(item, depth + 1, copies)
	}
	return result
}

// Request bodies are collected only for these routes, which carry DNS, zone and sharing data
// but no credentials. Every other route, including any added later, is left out: sign-in and
// account routes (passwords), connections/add and token_setup (Cloudflare tokens),
// shares/accept (invite tokens), cf/run (any Cloudflare command, such as a Worker secret),
// rule routes (bypass tokens inside expressions), r2_upload (file bytes) and the AI plan
// (pasted text).
const BODY_ROUTES = new Set(
	[
		'records',
		'dns_record',
		'create_record',
		'update_record',
		'patch_record',
		'delete_record',
		'import_zone',
		'export_zone',
		'zone',
		'zones',
		'accounts',
		'dns_lookup',
		'dns_propagation',
		'domain_search',
		'domain_endings',
		'update_ssl',
		'update_bot_fight_mode',
		'bot_management',
		'rulesets',
		'ruleset',
		'delete_rule',
		'dns_views',
		'dns_view',
		'dns_firewall_clusters',
		'dns_firewall_cluster',
		'turnstile_widgets',
		'capabilities',
		'renewals',
		'account_analytics',
		'r2_usage',
		'r2_download',
		'r2_adopt_bucket',
		'registrar_register',
		'ai_dns_editor/apply',
		'ai_dns_editor/status',
		'shares/list',
		'shares/save',
		'shares/remove',
		'shares/leave',
		'connections/list',
		'connections/prefer',
		'connections/rename',
		'connections/remove',
		'cf/search',
		'cf/browse',
		'cf/command'
	].map((route) => `/api/${route}`)
)

export function collectsRequestBody(url) {
	try {
		const path = new URL(String(url || ''), 'http://localhost').pathname.replace(/\/+$/, '')
		return BODY_ROUTES.has(path)
	} catch {
		return false
	}
}

// What a Console run (/api/cf/run) records: the command and its non-secret inputs. A value is
// kept only when it goes in the URL path or query string under a name that isn't secret, or is
// true/false; anything sent in the request body (a Worker secret's --text or --key-base64, say)
// is recorded by name only, as are inputs the catalogue doesn't describe.
const NOT_COLLECTED = '[not collected]'
const IN_URL = new Set(['path', 'query'])

function consoleValue(spec, value) {
	if (value === undefined || value === null || value === '') return undefined
	const names = [spec.name, ...[].concat(spec.key || [])]
	if (names.some((name) => isUrlSecret(String(name)))) return NOT_COLLECTED
	if (typeof value === 'boolean') return value
	if (!IN_URL.has(spec.in)) return NOT_COLLECTED
	if (typeof value === 'number') return value
	if (typeof value === 'string' && value.length <= 200) return scrubString(value)
	return NOT_COLLECTED
}

export function consoleRunFacts(command, input = {}) {
	const specs = new Map([...(command?.args || []), ...(command?.flags || [])].map((spec) => [spec.name, spec]))
	const pick = (values) => {
		if (!values || typeof values !== 'object' || Array.isArray(values)) return undefined
		const kept = {}
		for (const [name, value] of Object.entries(values)) {
			if (command?.command === 'registrar registrations search' && name === 'query') continue
			const shown = consoleValue(specs.get(name) || { name, in: 'body' }, value)
			if (shown !== undefined) kept[name] = shown
		}
		return Object.keys(kept).length ? kept : undefined
	}
	const body = input.body && typeof input.body === 'object' && !Array.isArray(input.body) ? input.body : null
	const scalar = (value) => (typeof value === 'string' && value.length <= 200 ? scrubString(value) : undefined)
	return {
		command: command?.command,
		method: command?.method,
		path: command?.path,
		target: scalar(input.target),
		zone: scalar(input.zone),
		account: scalar(input.account),
		accountOfZone: scalar(input.accountOfZone),
		dryRun: input.dryRun === true || undefined,
		args: pick(input.args),
		flags: pick(input.flags),
		body: input.body === undefined ? undefined : NOT_COLLECTED,
		bodyFields: body ? Object.keys(body) : undefined,
		files: input.files && typeof input.files === 'object' ? Object.keys(input.files) : undefined
	}
}

// Errors and transactions keep everything apart from secrets. Request cookies never leave the
// server, and the logged-in user (id and username) is set by the server and the app.
export function sanitizeSentryEvent(event) {
	try {
		if (!event || typeof event !== 'object') return null
		const safe = scrub(event)
		if (safe.request) {
			delete safe.request.cookies
			// Second line of defence for the server's body allowlist (sentry.server.config.js).
			if (!collectsRequestBody(safe.request.url)) delete safe.request.data
		}
		safe.tags = { ...safe.tags, application: SERVICE_NAME, service: SERVICE_NAME }
		return safe
	} catch {
		// A filter failure must never send unfiltered data, nor crash the app.
		return null
	}
}

// Spans keep their names, ops and attributes, without secrets. `data` is the static span form.
export function sanitizeSentrySpan(span) {
	try {
		return scrub(span)
	} catch {
		// Keep only the shape GlitchTip needs to place the span, never unfiltered text.
		const { span_id, trace_id, parent_span_id, op, start_timestamp, timestamp } = span || {}
		return {
			span_id,
			trace_id,
			parent_span_id,
			op,
			start_timestamp,
			timestamp,
			description: op || 'span',
			data: {}
		}
	}
}

// Every log line names the service, the host (servers only) and the runtime, and loses any
// secret that slipped into its text or attributes. A line the filter can't read is dropped.
export function logAttributesFor({ runtime, host }) {
	return (log) => {
		try {
			const attributes = scrub(log.attributes || {})
			attributes['service.name'] = SERVICE_NAME
			if (host) attributes['host.name'] = host
			attributes.runtime ||= runtime
			return { ...log, message: scrubString(String(log.message ?? '')), attributes }
		} catch {
			return null
		}
	}
}

// Node prints its own warnings (ExperimentalWarning, DeprecationWarning, a package.json with no
// "type", and so on) through console.error as "(node:123) [CODE] Name: text". They describe the
// runtime, not a fault in the app, so each kind is sent once per process as info and repeats
// are dropped.
const NODE_WARNING = /^\((?:node|[\w.-]+):\d+\) (?:\[([\w-]+)\] )?(\w*Warning)\b/
const seenNodeWarnings = new Set()

export function nodeWarningLog(log) {
	const message = typeof log?.message === 'string' ? log.message : ''
	const match = message.match(NODE_WARNING)
	if (!match) return undefined
	const [, code, name] = match
	const kind = code || name
	if (seenNodeWarnings.has(kind)) return null
	seenNodeWarnings.add(kind)
	const text = message
		.replace(/^\([^)]*\) /, '')
		.replace(/\n\(Use `[^`]*` to show where the warning was created\)/, '')
		.trim()
	return {
		...log,
		level: 'info',
		severityNumber: undefined,
		message: `node: ${text}`,
		attributes: { ...log.attributes, 'node.warning': name, ...(code && { 'node.warning_code': code }) }
	}
}

// Set while the shared logger echoes a line to the console, so the console integration
// doesn't send a second, attribute-less copy of a line the logger has already sent.
let echoing = false
export function echoToConsole(write) {
	echoing = true
	try {
		write()
	} finally {
		echoing = false
	}
}

// A 3xx or 4xx thrown with h3's createError is the app answering on purpose: sign in, not
// shared with you, too large. The SDK's own error hook already skips these, but its wrapper
// around server/middleware reports everything thrown there, so they're dropped here too.
// Errors that aren't h3's keep being reported whatever status they carry.
export function isDeliberateHttpError(error) {
	if (!error || typeof error !== 'object') return false
	const isH3 = error.constructor?.__h3_error__ === true || error.name === 'HTTPError'
	const status = Number(error.status ?? error.statusCode)
	return isH3 && status >= 300 && status < 500
}

// Another service (Cloudflare, OpenAI, a registry) failing on its side: a route marks the 503 it
// answers with `data.upstreamOutage`. The line is logged at info by log.outage; it isn't an issue.
export function isUpstreamOutageError(error) {
	try {
		const isH3 = error?.constructor?.__h3_error__ === true || error?.name === 'HTTPError'
		return isH3 && Number(error.status ?? error.statusCode) >= 500 && Boolean(error.data?.upstreamOutage)
	} catch {
		return false
	}
}

// What fetch() rejects with when no answer arrived, in Chrome, Safari and Firefox wording. Sentry's
// fetch instrumentation adds the host in brackets, as in "Load failed (dns.brth.dev)".
const FETCH_REJECTION =
	'(?:Failed to fetch|Load failed|NetworkError when attempting to fetch resource\\.?)(?: \\([^()\\s]+\\))?'
const FETCH_REJECTION_MESSAGE = new RegExp(`^${FETCH_REJECTION}$`)
// ofetch's FetchError for a request that got no answer: [POST] "/api/zones": <no response> Load failed.
// Not our own 90-second timeout, which says the server didn't answer.
const NO_RESPONSE_MESSAGE = /^\[[A-Z]+\] "[^"]*": <no response> (?!.*\b(?:timeout|timed out)\b)/i
// The same failures inside a log line or console message, which carry a logged error as text.
const NETWORK_FAILURE_TEXT = new RegExp(
	`(?:^|TypeError: )${FETCH_REJECTION}$|TypeError: ${FETCH_REJECTION}(?=[\\s,.;)"']|$)|\\[[A-Z]+\\] \\\\?"[^"]*\\\\?": <no response> (?!.*\\b(?:timeout|timed out)\\b)`,
	'i'
)

function errorChain(error) {
	const chain = []
	try {
		for (
			let value = error;
			value && typeof value === 'object' && !chain.includes(value) && chain.length < 6;
			value = value.cause
		)
			chain.push(value)
	} catch {
		// Keep what was read.
	}
	return chain
}

// A browser request that never got an answer because fetch() itself rejected: the visitor's
// connection dropped, the tab closed or navigation cancelled it. An error status from our server,
// our own request timeout and a TypeError thrown by our code aren't counted.
export function isVisitorNetworkFailure(error) {
	try {
		for (const value of errorChain(error)) {
			if (value.response) return false
			const name = String(value.name ?? '')
			const message = String(value.message ?? '')
			if (name === 'AbortError') return true
			if (name === 'FetchError') return NO_RESPONSE_MESSAGE.test(message)
			if (name === 'TypeError' && FETCH_REJECTION_MESSAGE.test(message)) return true
		}
	} catch {
		// Not recognised.
	}
	return false
}

export function isVisitorNetworkFailureEvent(event, hint) {
	if (isVisitorNetworkFailure(hint?.originalException)) return true
	return (event?.exception?.values || []).some(
		({ type, value = '' }) =>
			type === 'AbortError' ||
			(type === 'TypeError' && FETCH_REJECTION_MESSAGE.test(value)) ||
			(type === 'FetchError' && NO_RESPONSE_MESSAGE.test(value))
	)
}

// A log line about a request that got no answer: its text, or the error attached to it.
export function isVisitorNetworkFailureLog(log) {
	try {
		const attributes = log?.attributes || {}
		const type = attributeValue(attributes['error.type'])
		const message = attributeValue(attributes['error.message'])
		if (type && isVisitorNetworkFailure({ name: type, message })) return true
		return NETWORK_FAILURE_TEXT.test(String(log?.message ?? ''))
	} catch {
		return false
	}
}

// Headless and scripted browsers (scrapers, test runners, audits) throw errors no visitor sees.
// Googlebot is a real browser and still reports.
const AUTOMATED_BROWSER =
	/\b(?:Lightpanda|HeadlessChrome|PhantomJS|SlimerJS|HtmlUnit|jsdom|Zombie(?:\.js)?|Chrome-Lighthouse|Puppeteer|Playwright|Cypress|Selenium|WebDriver)\b/i

export function isAutomatedBrowser(navigatorLike = globalThis.navigator) {
	try {
		if (!navigatorLike) return false
		return navigatorLike.webdriver === true || AUTOMATED_BROWSER.test(String(navigatorLike.userAgent ?? ''))
	} catch {
		return false
	}
}

// Cap's widget (@cap.js/widget) runs its check from its own click handler without catching the
// result, so a failed check also surfaces as an unhandled rejection. Those errors carry one of
// the widget's codes and are already logged once, at the right level, by components/CapCheck.vue.
const CAP_WIDGET_CODES = new Set([
	'missing_endpoint',
	'network_error',
	'challenge_parse_error',
	'challenge_unsupported',
	'solve_failed',
	'instr_timeout',
	'instr_blocked',
	'redeem_failed',
	'invalid_solution',
	'invalid_expires',
	'wasm_load_failed',
	'worker_spawn_failed'
])
export const isCapWidgetError = (error) =>
	error instanceof Error && typeof error.code === 'string' && CAP_WIDGET_CODES.has(error.code)

// In the browser, a line about a request that got no answer is the visitor's connection: info.
function visitorNetworkInfo(runtime, log) {
	if (runtime !== 'browser' || !['warn', 'error', 'fatal'].includes(log?.level)) return log
	return isVisitorNetworkFailureLog(log) ? { ...log, level: 'info', severityNumber: undefined } : log
}

// `http` replaces the SDK's default HTTP integration, to control which request bodies it reads.
// `force` (SENTRY_FORCE) lets deliberate local testing through the local-address filter.
// `requestUrl` returns the URL of the server request in progress, to filter its log lines.
export function sentryOptions({
	dsn,
	environment,
	runtime,
	host,
	disabled = false,
	force = false,
	requestUrl,
	consoleLogs,
	http
}) {
	const addAttributes = logAttributesFor({ runtime, host })
	const sendEvent = (event) => (!force && isLocalEvent(event) ? null : sanitizeSentryEvent(event))
	const currentRequestUrl = () => {
		try {
			return requestUrl?.()
		} catch {
			return undefined
		}
	}
	return {
		dsn,
		enabled: Boolean(dsn) && environment !== 'test' && !disabled,
		environment,
		sampleRate: 1,
		tracesSampleRate: environment === 'production' ? 0.01 : 0,
		traceLifecycle: 'static',
		tracePropagationTargets: [],
		enableLogs: true,
		// GlitchTip doesn't use release-health sessions, client reports, metrics, replay or profiles.
		sendClientReports: false,
		includeServerName: Boolean(host),
		dataCollection: {
			userInfo: true,
			cookies: false,
			httpHeaders: { request: true, response: false },
			httpBodies: ['incomingRequest'],
			urlQueryParams: true,
			graphQL: { document: true, variables: true },
			genAI: { inputs: false, outputs: false },
			mcp: { inputs: false, outputs: false },
			databaseQueryData: false,
			queues: false,
			stackFrameVariables: false
		},
		initialScope: { tags: { application: SERVICE_NAME, service: SERVICE_NAME, runtime } },
		integrations: (defaults) => [
			...defaults.filter(
				(integration) =>
					!['BrowserSession', 'ProcessSession'].includes(integration.name) &&
					!(http && integration.name === http.name)
			),
			...(http ? [http] : []),
			...(consoleLogs ? [consoleLogs] : [])
		],
		// Our faults only: not a refusal we chose to send, Cap's widget, another service failing,
		// or a visitor's dropped connection.
		beforeSend: (event, hint) =>
			isDeliberateHttpError(hint?.originalException) ||
			isCapWidgetError(hint?.originalException) ||
			isUpstreamOutageError(hint?.originalException) ||
			(runtime === 'browser' && isVisitorNetworkFailureEvent(event, hint))
				? null
				: sendEvent(event),
		beforeSendTransaction: sendEvent,
		beforeBreadcrumb: (breadcrumb) => scrub(breadcrumb),
		beforeSendLog: (log) => {
			if (!force && isLocalLog(log, currentRequestUrl())) return null
			const fromConsole = log.attributes?.['sentry.origin'] === 'auto.log.console'
			if (echoing && fromConsole) return null
			const warning = fromConsole ? nodeWarningLog(log) : undefined
			if (warning === null) return null
			return addAttributes(visitorNetworkInfo(runtime, warning || log))
		},
		beforeSendMetric: () => null
	}
}
