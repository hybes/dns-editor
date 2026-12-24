import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { log, logText, logValue, msSince } from '../../shared/utils/log.js'

// Use the runtime's global fetch (undici on Node 18+/Nitro). Unlike node-fetch v2 it
// natively serializes Web FormData/Blob, which multipart requests such as zone import need.

const cfCache = globalThis.__cfFetchCache || new Map()

if (!globalThis.__cfFetchCache) {
	globalThis.__cfFetchCache = cfCache
}

// Bound the in-memory cache so a flood of distinct paths can't exhaust memory.
const MAX_CACHE_ENTRIES = 1000

// Cloudflare's API. CLOUDFLARE_API_BASE points the server at a stand-in Cloudflare for the
// end-to-end tests (scripts/test-e2e.mjs); leave it unset everywhere else.
const API_BASE = (process.env.CLOUDFLARE_API_BASE || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '')

// Cloudflare occasionally stalls; give up rather than leave a page spinning forever. Routes
// that move a large file pass a longer `timeout`.
const REQUEST_TIMEOUT_MS = 20_000

const sweepCache = () => {
	const now = Date.now()
	for (const [key, entry] of cfCache) {
		if (entry?.value && entry.expiresAt <= now) cfCache.delete(key)
	}
	if (cfCache.size <= MAX_CACHE_ENTRIES) return
	// Evict oldest resolved entries until back under the cap; never evict an in-flight
	// pending entry, or its own write-back would be silently skipped.
	const overflow = cfCache.size - MAX_CACHE_ENTRIES
	let removed = 0
	for (const key of cfCache.keys()) {
		const entry = cfCache.get(key)
		if (entry && !entry.value) continue
		cfCache.delete(key)
		if (++removed >= overflow) break
	}
}

// A path segment that URLs treat as "this folder" or "up one", written plainly or encoded.
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i

// Reject path traversal / control characters before a value is interpolated into a
// Cloudflare API URL. IDs come from client-supplied bodies, so this guards against a
// crafted zone/record id breaking out of the intended path. Dots inside a segment, as in an
// R2 key like notes..txt, are fine; fetch only resolves segments that are just . or ..
const assertSafePath = (path) => {
	if (typeof path !== 'string' || !path.startsWith('/')) {
		throw new Error('Invalid API path')
	}
	if (path.split('/').some((segment) => DOT_SEGMENT.test(segment)) || /[\s<>"\\^`{}|]/.test(path)) {
		throw new Error('Invalid API path')
	}
}

// Query strings come from URLSearchParams (see cfCommand.js), so they are already encoded;
// this only stops a stray space or fragment turning into a different request.
const assertSafeQuery = (query) => {
	if (query && (typeof query !== 'string' || !query.startsWith('?') || /[\s#]/.test(query))) {
		throw new Error('Invalid API query')
	}
}

const cloneValue = (value) => {
	if (value === null || value === undefined) return value
	if (typeof structuredClone === 'function') return structuredClone(value)
	return JSON.parse(JSON.stringify(value))
}

const getApiHash = (apiKey) =>
	createHash('sha1')
		.update(typeof apiKey === 'string' ? apiKey.trim() : '')
		.digest('hex')

const getCacheKey = ({ apiHash, method, url }) => `${method}:${apiHash}:${url}`

const bearer = (apiKey) => `Bearer ${typeof apiKey === 'string' ? apiKey.trim() : ''}`

const errorEnvelope = (message) => ({ success: false, errors: [{ message }] })

const timeoutEnvelope = (timeout = REQUEST_TIMEOUT_MS) =>
	errorEnvelope(`Cloudflare didn’t respond within ${Math.round(timeout / 1000)} seconds. Try again.`)

const isTimeout = (error) => error?.name === 'TimeoutError' || error?.name === 'AbortError'

// "81057 Record already exists; 1004 DNS Validation Error", for log lines.
export const describeCfErrors = (data) =>
	(Array.isArray(data?.errors) ? data.errors : [])
		.map((item) => [item?.code, item?.message].filter(Boolean).map(logValue).join(' '))
		.filter(Boolean)
		.join('; ')
		.slice(0, 500)

const pathOnly = (url) => String(url).split('?')[0]

export const isRedirectRulesetCreate = ({ method, path, body }) =>
	method === 'POST' &&
	/^\/zones\/[^/]+\/rulesets$/.test(path) &&
	body?.kind === 'zone' &&
	body.phase === 'http_request_dynamic_redirect'

// A second entry point is refused even when the existing ruleset has room for more rules.
const redirectLimit = {
	statuses: [400],
	code: 20217,
	reason: "'zone' is not a valid value for kind because exceeded maximum number of zone rulesets for phase http_request_dynamic_redirect",
	message:
		'This zone already has a redirect ruleset. On the Rules page, select Refresh rules. In Console, use rulesets entrypoint get to find its ID, then rulesets rules create to add a redirect.',
	logRefusal: true
}

// Warns about Cloudflare answers that mean something degraded: a 5xx, rate limiting, a body
// that isn't JSON, or a write that Cloudflare refused. Failed reads are usually a missing
// permission the pages already explain. For Console lookups we recognise those explicitly.
function noteResponse({ method, url, response, data, started, policy, invalid }) {
	const status = response.status
	// Some deletes answer 204 with no body at all, which is still a success. A 200 whose body
	// isn't JSON (an HTML error page from a proxy, say) is worth a warning.
	if (!policy && !data && response.ok && (status === 204 || response.headers.get('content-length') === '0')) return
	const reportFailure = policy
		? invalid || !response.ok || data?.success !== true
		: method !== 'GET' && method !== 'HEAD' && (!response.ok || data?.success === false)
	if (status < 500 && status !== 429 && data && !reportFailure) return
	const path = pathOnly(url)
	const codes = (Array.isArray(data?.errors) ? data.errors : []).map((item) => item?.code).filter(Boolean)
	const errors = policy ? codes.filter(Number.isInteger).join(', ') : describeCfErrors(data)
	const facts = {
		method,
		path,
		url: policy ? path : url,
		'http.status_code': status,
		durationMs: msSince(started),
		cfRay: response.headers.get('cf-ray') || undefined,
		cfErrors: errors || undefined,
		cfErrorCodes: policy ? codes.filter(Number.isInteger) : codes
	}
	let what = 'failed'
	if (status === 429) what = 'rate limited'
	else if (invalid && response.ok) what = 'returned an invalid response'
	else if (!data) what = 'answered without JSON'
	const line = logText`${method} ${path} ${what} ${status}${errors ? logText` (${errors})` : ''}`
	// Cloudflare failing or limiting us is theirs; the page shows its message.
	if (status >= 500 || status === 429)
		log.outage('cloudflare', line, { ...facts, once: `${method} ${path} ${status}`, windowMs: 60_000 })
	else log.warn('cloudflare', line, facts)
}

// Node's fetch() rejects with this when the connection to Cloudflare fails or drops.
const isConnectionFailure = (error) => error?.name === 'TypeError' && error?.message === 'fetch failed'

// Resolves to { response }, { retry: true } for a recoverable first attempt, or { failed } with an error envelope when Cloudflare doesn't
// answer in time or the connection fails. Other errors, such as a token that isn't a valid
// header value, throw.
const cloudflareFetch = async (path, init, timeout = REQUEST_TIMEOUT_MS, { lookup, canRetry } = {}) => {
	const started = performance.now()
	const method = init?.method || 'GET'
	try {
		const response = await fetch(`${API_BASE}${path}`, {
			...init,
			signal: AbortSignal.timeout(timeout)
		})
		// A lookup can stall after the headers. Use the same retry and outage handling
		// as a timeout before the headers arrive.
		if (lookup) return { response, data: await readJson(response, timeout, lookup) }
		return { response }
	} catch (error) {
		if (canRetry && (isTimeout(error) || isConnectionFailure(error))) return { retry: true }
		if (isTimeout(error)) {
			log.outage('cloudflare', logText`${method} ${pathOnly(path)} timed out after ${timeout} ms`, {
				method,
				path: pathOnly(path),
				url: lookup ? pathOnly(path) : path,
				timeoutMs: timeout,
				durationMs: msSince(started),
				once: `timeout ${method} ${pathOnly(path)}`,
				windowMs: 60_000
			})
			return { failed: timeoutEnvelope(timeout) }
		}
		const reason = error?.cause?.code || (lookup ? error?.name : error?.message)
		// Once a minute per cause: an outage is one line with a count, not one per request.
		const write = isConnectionFailure(error) ? log.outage : log.error
		write('cloudflare', logText`${method} ${pathOnly(path)} couldn’t connect: ${reason}`, {
			method,
			path: pathOnly(path),
			url: lookup ? pathOnly(path) : path,
			durationMs: msSince(started),
			error: lookup ? undefined : error,
			once: `connect ${reason}`,
			windowMs: 60_000
		})
		if (isConnectionFailure(error)) return { failed: errorEnvelope('Couldn’t reach Cloudflare. Try again.') }
		throw error
	}
}

const readJson = async (response, timeout, lookup) => {
	try {
		return await response.json()
	} catch (error) {
		if (isTimeout(error)) {
			// A non-success status and Retry-After are usable even if the body stalls.
			if (lookup && !response.ok) return null
			if (lookup) throw error
			return timeoutEnvelope(timeout)
		}
		return null
	}
}

// Retry-After may be a delay in seconds or an HTTP date.
function retryDelay(header) {
	if (!header) return 250
	const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()
	return Math.max(250, ms)
}

function invalidEnvelope(data, policy) {
	if (data?.success === true) {
		return (
			(policy.validResult && !policy.validResult(data.result)) ||
			(data.errors !== undefined && (!Array.isArray(data.errors) || data.errors.length > 0))
		)
	}
	return (
		data?.success !== false ||
		!Array.isArray(data.errors) ||
		!data.errors.length ||
		data.errors.some(
			(error) =>
				!error ||
				typeof error.message !== 'string' ||
				(error.error_chain != null && !Array.isArray(error.error_chain))
		)
	)
}

// `body` is sent as JSON; `rawBody` is sent as it is with `contentType`, for the few
// endpoints that take another format (SCIM, KV values). `headers` are the extra request
// headers some commands set, such as Prefer.
const performRequest = async (request, canRetry = Boolean(request.lookup)) => {
	const { token, method, url, headers, body, rawBody, contentType, timeout, lookup, policy } = request
	const started = performance.now()
	const raw = rawBody !== undefined
	// A command can set the content type itself, such as an R2 object's (`--content-type`).
	const given = Object.entries(headers || {}).find(([name]) => name.toLowerCase() === 'content-type')
	const others = Object.fromEntries(
		Object.entries(headers || {}).filter(([name]) => name.toLowerCase() !== 'content-type')
	)
	// Split the usual timeout between the two attempts for a read-only lookup.
	const {
		response,
		failed,
		retry,
		data: lookupData
	} = await cloudflareFetch(
		url,
		{
			method,
			headers: {
				...others,
				Authorization: bearer(token),
				'Content-Type': given?.[1] || (raw ? contentType || 'application/octet-stream' : 'application/json')
			},
			body: raw ? rawBody : body == null ? undefined : JSON.stringify(body)
		},
		lookup ? REQUEST_TIMEOUT_MS / 2 : timeout,
		{ lookup, canRetry }
	)
	if (failed) return failed

	const data = lookup ? lookupData : await readJson(response, timeout)
	const invalid = policy && response && invalidEnvelope(data, policy)
	// Only the selected read-only commands may be replayed. Honour a longer Retry-After
	// by returning the failure instead of holding the page open.
	if (canRetry && (retry || response.status >= 500 || (response.ok && invalid) || response.status === 429)) {
		const wait = retryDelay(response?.headers.get('retry-after'))
		if (wait <= 1000) {
			await delay(wait)
			return performRequest(request, false)
		}
	}
	if (
		policy &&
		!invalid &&
		policy.statuses.includes(response.status) &&
		data.success === false &&
		data.errors.every(
			(error) => error.code === policy.code && error.message === policy.reason && !error.error_chain?.length
		)
	) {
		if (policy.logRefusal) {
			log.info('cloudflare', logText`${method} ${pathOnly(url)} refused ${response.status} (${policy.code})`, {
				'http.status_code': response.status,
				cfErrorCodes: [policy.code]
			})
		}
		return { ...data, errors: data.errors.map((error) => ({ ...error, message: policy.message })) }
	}
	noteResponse({ method, url, response, data, started, policy, invalid })
	if (lookup && (response.status >= 500 || response.status === 429)) {
		return errorEnvelope('Cloudflare couldn’t complete the lookup. Try again later.')
	}
	if (invalid) {
		if (!lookup)
			return errorEnvelope('Cloudflare didn’t confirm the change. Check the ruleset before trying again.')
		return errorEnvelope('Cloudflare didn’t return a valid answer. Try again.')
	}

	if (!data) {
		// A proxy error page with HTTP 200 isn't a successful read or write. Only
		// acknowledge requests that can legitimately finish without a response body.
		if (response.ok) {
			if (
				response.status === 204 ||
				response.status === 205 ||
				method === 'HEAD' ||
				(method !== 'GET' && response.headers.get('content-length') === '0')
			) {
				return { success: true, errors: [], messages: [], result: null }
			}
			return errorEnvelope('Cloudflare didn’t return a valid response. Try again.')
		}
		return errorEnvelope(`HTTP Error: ${response.status}`)
	}

	if (!response.ok && data.success !== false) {
		return errorEnvelope(`HTTP Error: ${response.status}`)
	}

	return data
}

const getCachedResponse = async ({ apiKey, method, path, query, cacheTtl, fresh, ...request }) => {
	const url = `${path}${query}`
	if (!cacheTtl || cacheTtl <= 0 || method !== 'GET') {
		return performRequest({ token: apiKey, method, url, ...request })
	}

	const apiHash = getApiHash(apiKey)
	const cacheKey = getCacheKey({ apiHash, method, url })
	const now = Date.now()
	let entry = cfCache.get(cacheKey)

	// An explicit refresh drops a stored answer but still shares a request already in flight.
	if (fresh && entry?.value) {
		cfCache.delete(cacheKey)
		entry = undefined
	}

	if (entry?.value && entry.expiresAt > now) {
		return cloneValue(entry.value)
	}

	if (entry?.promise) {
		return cloneValue(await entry.promise)
	}

	// Invalidation matches on `path`, which carries the query so a prefix also clears
	// filtered and paginated reads of the same list.
	const pendingEntry = { apiHash, method, path: url, expiresAt: now + cacheTtl }

	pendingEntry.promise = performRequest({ token: apiKey, method, url, ...request })
		.then((data) => {
			// Only persist the resolved value if this entry is still the live one.
			// An invalidate() (or a newer request) may have replaced/removed it meanwhile.
			// Failures are never cached, so a retry goes back to Cloudflare.
			if (cfCache.get(cacheKey) === pendingEntry) {
				if (data?.success === true) {
					cfCache.set(cacheKey, {
						apiHash,
						method,
						path: url,
						expiresAt: Date.now() + cacheTtl,
						value: cloneValue(data)
					})
					sweepCache()
				} else {
					cfCache.delete(cacheKey)
				}
			}
			return data
		})
		.catch((error) => {
			if (cfCache.get(cacheKey) === pendingEntry) cfCache.delete(cacheKey)
			throw error
		})

	cfCache.set(cacheKey, pendingEntry)

	return cloneValue(await pendingEntry.promise)
}

export function invalidateCfCache({ apiKey, paths = [] } = {}) {
	const apiHash = apiKey ? getApiHash(apiKey) : ''

	for (const [cacheKey, entry] of cfCache.entries()) {
		if (entry?.method !== 'GET') continue
		if (apiHash && entry.apiHash !== apiHash) continue
		if (paths.length && !paths.some((prefix) => entry.path.startsWith(prefix))) continue
		cfCache.delete(cacheKey)
	}
}

// Content types shown as text; anything else (a PDF, a screenshot) comes back as base64.
const TEXT_TYPES = /^(text\/|application\/(json|xml|javascript|x-ndjson|dns)|[^;]*\+(json|xml))/i

// Fetch a response that isn't Cloudflare's JSON envelope, such as the BIND zone-file export
// or an R2 object. `body`, when given, is sent as JSON. Failures still come back as the JSON
// envelope. Not cached.
// Resolves to { success: true, contentType, text } or { success: true, contentType, base64 };
// with `as: 'buffer'`, to { success: true, contentType, buffer } for routes that pass the
// bytes straight on, such as a file download.
export async function cfFetchRaw({ apiKey, method = 'GET', path, query = '', headers, body, as, timeout }) {
	assertSafePath(path)
	assertSafeQuery(query)
	const started = performance.now()
	const { response, failed } = await cloudflareFetch(
		`${path}${query}`,
		{
			method,
			headers: {
				...headers,
				Authorization: bearer(apiKey),
				...(body != null && { 'Content-Type': 'application/json' })
			},
			body: body == null ? undefined : JSON.stringify(body)
		},
		timeout
	)
	if (failed) return failed
	let bytes
	try {
		bytes = Buffer.from(await response.arrayBuffer())
	} catch (error) {
		if (isTimeout(error)) return timeoutEnvelope(timeout)
		throw error
	}
	if (!response.ok) {
		// Failures come back as Cloudflare's JSON envelope; keep its message when present.
		let data = null
		try {
			data = JSON.parse(bytes.toString('utf8'))
		} catch {
			// Not JSON; fall through to the status code.
		}
		noteResponse({ method, url: `${path}${query}`, response, data, started })
		if (data?.errors?.length) return { success: false, errors: data.errors }
		if (response.status >= 500) return errorEnvelope('Cloudflare is unavailable. Try again in a moment.')
		return errorEnvelope(`HTTP Error: ${response.status}`)
	}
	const contentType = response.headers.get('content-type') || ''
	if (as === 'buffer') return { success: true, contentType, buffer: bytes }
	if (!contentType || TEXT_TYPES.test(contentType)) {
		return { success: true, contentType, text: bytes.toString('utf8') }
	}
	return { success: true, contentType, base64: bytes.toString('base64') }
}

// Send a multipart/form-data body (e.g. the BIND zone-file import endpoint, which expects a
// `file` field). Returns the parsed JSON envelope.
export async function cfFetchMultipart({ apiKey, method = 'POST', path, query = '', headers, form }) {
	assertSafePath(path)
	assertSafeQuery(query)
	const started = performance.now()
	const { response, failed } = await cloudflareFetch(`${path}${query}`, {
		method,
		headers: { ...headers, Authorization: bearer(apiKey) },
		body: form
	})
	if (failed) return failed
	const data = await readJson(response)
	noteResponse({ method, url: `${path}${query}`, response, data, started })
	if (!data) {
		return errorEnvelope(`HTTP Error: ${response.status}`)
	}
	return data
}

// `fresh: true` skips a stored GET answer, for explicit refreshes and retries; `timeout` is in
// milliseconds. `query` is an encoded query string starting with `?`; keeping it apart from
// `path` lets the path checks run on the part that names the resource.
export async function cfFetch({
	apiKey,
	method = 'GET',
	path,
	query = '',
	headers,
	body,
	rawBody,
	contentType,
	cacheTtl = 0,
	fresh = false,
	lookup,
	timeout
}) {
	assertSafePath(path)
	assertSafeQuery(query)
	const upperMethod = typeof method === 'string' ? method.toUpperCase() : 'GET'

	return getCachedResponse({
		apiKey,
		method: upperMethod,
		path,
		query,
		headers,
		body,
		rawBody,
		contentType,
		cacheTtl,
		fresh,
		lookup,
		policy: isRedirectRulesetCreate({ method: upperMethod, path, body }) ? redirectLimit : lookup,
		timeout
	})
}
