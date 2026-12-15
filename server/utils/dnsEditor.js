import { CHECK_TYPES } from '#shared/utils/dnsTypes'
import { isIP } from 'node:net'
import { cfCommand } from './cfCommand'
import { buildRecordBody } from './dnsRecordBody'

const RECORDS_PER_PAGE = 500
const PAGE_CONCURRENCY = 4
export const editableTypes = CHECK_TYPES
export const dnsHost = (value) =>
	String(value ?? '')
		.trim()
		.toLowerCase()
		.replace(/\.$/, '')
export const inZone = (name, zone) => name === zone || name.endsWith(`.${zone}`)
const validHost = (value) =>
	value.length > 0 &&
	value.length <= 253 &&
	value.split('.').every((label) => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label))

// Ambiguous dotted owners need the full zone. Relative service names such as
// google._domainkey and _dmarc.mail are common in provider instructions.
export const normalizeRecordName = (value, zone) => {
	if (typeof value !== 'string') return ''
	const name = dnsHost(value)
	if (name === '@') return zone
	if (!validHost(name)) return ''
	if (inZone(name, zone)) return name
	if (value.trim().endsWith('.') || (name.includes('.') && !name.split('.').some((label) => label.startsWith('_'))))
		return ''
	const fqdn = `${name}.${zone}`
	return validHost(fqdn) ? fqdn : ''
}
export const getDisplayName = (name, zone) => (name === zone ? '@' : name.slice(0, -(zone.length + 1)))

// Cloudflare and DoH can represent one TXT as several quoted character strings.
// Preserve whitespace, case and punctuation inside the strings.
export function txtValue(value) {
	const raw = String(value ?? '').trim()
	if (!/^"(?:[^"\\]|\\.)*"(?:\s*"(?:[^"\\]|\\.)*")*$/.test(raw)) return raw
	return [...raw.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((part) => part[1].replace(/\\(["\\])/g, '$1')).join('')
}
export const isSpf = (value) => /^v=spf1(?:\s|$)/i.test(txtValue(value).trim())
export const isDmarc = (value) => /^v=DMARC1(?:\s*;|$)/i.test(txtValue(value).trim())
export const isSelector = (name) => name.includes('._domainkey.')
export const dnsValue = (type, content) => {
	if (type === 'TXT') return txtValue(content)
	if (type === 'AAAA' && isIP(content) === 6 && !content.includes('%'))
		return new URL(`http://[${content}]/`).hostname.slice(1, -1)
	if (type === 'MX' && content === '.') return '.'
	return dnsHost(content)
}

export function indexRecords(records) {
	const byName = new Map()
	for (const item of records) {
		const name = dnsHost(item.name)
		if (!byName.has(name)) byName.set(name, [])
		byName.get(name).push(item)
	}
	return byName
}

const normalizeProposedRecord = (record, zoneName) => {
	const type = typeof record?.type === 'string' ? record.type.toUpperCase().trim() : ''
	const name = normalizeRecordName(record?.name, zoneName)
	if (!name || !editableTypes.includes(type) || typeof record.content !== 'string') return null
	const content = dnsValue(type, record.content)
	if (!content || content.length > 4096 || /\p{Cc}/u.test(content)) return null
	if (type === 'A' && isIP(content) !== 4) return null
	if (type === 'AAAA' && (isIP(content) !== 6 || content.includes('%'))) return null
	if (['MX', 'CNAME'].includes(type) && (!validHost(content) || !content.includes('.') || isIP(content))) return null
	try {
		const payload = buildRecordBody({
			type,
			name,
			content,
			ttl: record.ttl ?? 1,
			priority: record.priority,
			proxied: record.proxied === true
		})
		return { ...payload, displayName: getDisplayName(name, zoneName), priority: payload.priority ?? null }
	} catch {
		return null
	}
}

const policy = (r) => {
	if (r.type !== 'TXT') return ''
	if (isSpf(r.content)) return 'SPF'
	if (isDmarc(r.content)) return 'DMARC'
	if (isSelector(r.name)) return 'DKIM'
	return ''
}

const decision = (record, existing, proposed, byName, zone) => {
	const { name, type, content, priority } = record
	const same = existing.filter((item) => item.type === type)
	const exact = same.find(
		(item) => dnsValue(type, item.content) === content && (type !== 'MX' || Number(item.priority) === priority)
	)
	const purpose = policy(record)
	const conflict = (reason, other) => ({
		action: 'conflict',
		reason,
		existingContent: other?.content,
		existingRecordId: other?.id
	})
	if (exact)
		return {
			action: 'exists',
			reason: 'Exact match in Cloudflare.',
			existingRecordId: exact.id,
			existingProxied: exact.proxied
		}
	// Parent-side changes below a delegation would not control the public answer.
	for (let owner = name; owner !== zone && owner.includes('.'); owner = owner.slice(owner.indexOf('.') + 1)) {
		if (byName.get(owner)?.some((item) => item.type === 'NS'))
			return conflict('This name is delegated. Check the authoritative zone before editing.')
	}
	if (purpose === 'DKIM' && !/(?:^|;)\s*p=\s*[^;\s]/i.test(content))
		return conflict('Use the complete DKIM public key from your sending provider.')
	if (proposed.some((other) => other !== record && (type === 'CNAME' || other.type === 'CNAME')))
		return conflict('The proposed records disagree about this alias. Check the instructions.')
	if (type === 'CNAME') {
		if (existing.some((item) => item.type !== 'CNAME') || same.length > 1)
			return conflict('This name already has other records. Check them before using an alias.')
		// Don't rely on another alias change succeeding first. Any one
		// reviewed update may fail, leaving the current target in place.
		const visited = new Set([name])
		let next = content
		while (next) {
			if (visited.has(next)) return conflict('This alias would create a loop.')
			if (visited.size >= 32) return conflict('The alias chain is too long to verify.')
			visited.add(next)
			const links = (byName.get(next) || []).filter((item) => item.type === 'CNAME')
			if (new Set(links.map((item) => dnsHost(item.content))).size > 1)
				return conflict('Review the other alias change first, then check this target again.')
			next = dnsHost(links[0]?.content)
		}
		if (same.length)
			return {
				action: 'update',
				reason: 'Replaces the alias target. Proxy and other settings stay unchanged.',
				existingRecordId: same[0].id,
				existingContent: same[0].content,
				existingProxied: same[0].proxied
			}
	}
	const alias = existing.find((item) => item.type === 'CNAME')
	if (alias) return conflict('This name is an alias. Check its target before adding other records.', alias)
	if (purpose) {
		const other = same.find((item) => policy(item) === purpose)
		if (other)
			return conflict(
				`A different ${purpose} record already exists here. Review the existing record instead of adding another.`,
				other
			)
		if (proposed.some((item) => item !== record && policy(item) === purpose))
			return conflict(`Choose one ${purpose} policy for this name.`)
		if (
			purpose === 'DMARC' &&
			(!name.startsWith('_dmarc.') || !/;\s*p=(?:none|quarantine|reject)\s*(?:;|$)/i.test(content))
		)
			return conflict('Check the _dmarc name and policy with your mail provider.')
	}
	if (type === 'MX') {
		if (
			same.some((item) => item.content === '.' || dnsHost(item.content) === content) ||
			proposed.some((item) => item !== record && item.type === 'MX' && item.content === content)
		)
			return conflict('Check the existing mail routing and MX priorities first.')
		if (byName.get(content)?.some((item) => item.proxied || item.type === 'CNAME'))
			return conflict('An MX target needs a DNS-only address, not an alias or proxy.')
	}
	if (
		['A', 'AAAA'].includes(type) &&
		existing.some((item) => ['A', 'AAAA'].includes(item.type) && Boolean(item.proxied) !== record.proxied)
	)
		return conflict(
			'The other addresses here use a different proxy setting. Check the proxy status before adding this address.'
		)
	const label = purpose || type
	return {
		action: 'create',
		reason: same.length
			? `No matching ${label} record. Keeps the existing ${type} values.`
			: `No matching ${label} record in Cloudflare.`
	}
}

export function buildDnsPlan({ proposedRecords = [], existingRecords = [], zoneName, warnings = [] }) {
	const existing = indexRecords(existingRecords)
	const unique = new Map()
	const notes = [...warnings]
	for (const [i, raw] of proposedRecords.entries()) {
		const record = normalizeProposedRecord(raw, zoneName)
		if (!record) {
			notes.push(
				`Record ${i + 1} was skipped. Check the type, the name within ${zoneName}, the value and any MX priority.`
			)
			continue
		}
		const { type, name, content, priority } = record
		unique.set(JSON.stringify([type, name, content, priority]), record)
	}
	const proposed = [...unique.values()]
	const grouped = indexRecords(proposed)
	const combined = new Map(existing)
	for (const [name, items] of grouped) combined.set(name, [...items, ...(existing.get(name) || [])])
	const counts = { create: 0, update: 0, exists: 0, conflict: 0 }
	const records = proposed.map((record, i) => {
		const result = decision(record, existing.get(record.name) || [], grouped.get(record.name), combined, zoneName)
		counts[result.action]++
		return { ...record, ...result, key: String(i) }
	})
	return { records, counts, warnings: [...new Set(notes)] }
}
// Runs `task` for each item with at most `limit` in flight, keeping results in input order.
export const mapWithConcurrency = async (items, limit, task) => {
	const results = new Array(items.length)
	let next = 0
	const worker = async () => {
		while (next < items.length) {
			const index = next++
			results[index] = await task(items[index])
		}
	}
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
	return results
}

const failureEnvelope = (error) => ({
	success: false,
	errors: [{ message: error?.message || 'Cloudflare didn’t respond' }]
})

// Loads every page of a zone's records. If page 1 fails, the whole request fails with
// Cloudflare's error. A later page that still fails after one retry, or a total that doesn't
// add up, returns what did load flagged partial:true with a message, so an incomplete list
// never passes for a complete one. Pages load a few at a time to stay clear of rate limits.
export async function fetchAllDnsRecords({ apiKey, zoneId, cacheTtl = 15000, fresh = false }) {
	const getPage = (page) =>
		cfCommand({
			apiKey,
			command: 'dns records list',
			zone: zoneId,
			flags: { 'per-page': RECORDS_PER_PAGE, page },
			cacheTtl,
			fresh
		})
			.then((data) =>
				data?.success && !Array.isArray(data.result)
					? failureEnvelope({ message: 'Cloudflare didn’t return a list of records. Try again.' })
					: data
			)
			.catch(failureEnvelope)

	const first = await getPage(1)
	if (!first?.success) {
		return { ...first, success: false, result: [] }
	}

	const reported = Number(first.result_info?.total_pages ?? 1)
	const totalPages = Number.isSafeInteger(reported) && reported >= 0 ? Math.min(reported || 1, 200) : 1
	const totalCount = Number(first.result_info?.total_count) || 0
	const laterPages = Array.from({ length: Math.max(0, totalPages - 1) }, (_, index) => index + 2)

	const pages = await mapWithConcurrency(laterPages, PAGE_CONCURRENCY, async (page) => {
		const data = await getPage(page)
		return data?.success ? data : getPage(page)
	})

	// Keyed by ID so a record that moved between pages while loading isn't listed twice.
	const byId = new Map()
	for (const record of first.result || []) byId.set(record?.id, record)
	const failures = []
	for (const data of pages) {
		if (data?.success) {
			for (const record of data.result || []) byId.set(record?.id, record)
		} else {
			failures.push(data?.errors?.[0]?.message || '')
		}
	}

	if (byId.has(undefined)) return failureEnvelope({ message: 'Cloudflare returned a record without an ID.' })
	const result = [...byId.values()]
	const expected = Math.max(totalCount, result.length)
	const resultInfo = { count: result.length, total_count: expected }

	if (first.result.length >= RECORDS_PER_PAGE && first.result_info?.total_pages == null && !totalCount)
		failures.push('Missing pagination details')
	if (reported > 200 || !Number.isSafeInteger(reported) || reported < 0)
		failures.push('Invalid or excessive page count')
	if (!failures.length && (first.result_info?.total_count == null || result.length === totalCount)) {
		return { success: true, errors: [], messages: first.messages || [], result, result_info: resultInfo }
	}

	const pagesLabel = failures.length === 1 ? 'one page' : `${failures.length} pages`
	const detail = failures[0] ? `: ${failures[0].replace(/\.$/, '')}` : ''
	const reason = failures.length
		? `Cloudflare didn’t return ${pagesLabel}${detail}.`
		: 'Records changed while the list was loading.'

	return {
		success: true,
		partial: true,
		message: `Only ${result.length} of ${expected} records loaded. ${reason}`,
		errors: [],
		messages: first.messages || [],
		result,
		result_info: resultInfo
	}
}

export function buildCloudflareDnsPayload(change) {
	const { type, name, content, priority, ttl, proxied } = change
	return buildRecordBody({ type, name, content, priority, ttl, proxied })
}
