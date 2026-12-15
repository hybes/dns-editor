import { createError } from 'h3'
import { allows } from '#shared/utils/access'
import { randomId, sha256 } from './secrets'
import { cfCommand } from './cfCommand'
import { buildDnsPlan, fetchAllDnsRecords, dnsHost, inZone } from './dnsEditor'
import { isCloudflareId } from './ids'

// Short-lived, single-use reviews. The browser submits only an opaque review ID
// and selected row keys. It cannot change an action, target, content or record ID.
const reviews = new Map()
const active = new Set()
const TTL = 10 * 60_000
export const mayApply = (event) => !event.context.access?.shared || allows(event.context.access.levels.records, 'edit')
export const dnsScope = (event, zoneId) =>
	sha256(JSON.stringify([event.context.user.id, event.context.access?.ownerId, zoneId, event.context.cfToken]))
const version = (rows) =>
	sha256(
		JSON.stringify(
			rows
				.map((row) => [
					row.id,
					row.name,
					row.type,
					row.content,
					row.priority,
					row.ttl,
					row.proxied,
					row.modified_on,
					row.data,
					row.settings
				])
				.sort(([a], [b]) => a.localeCompare(b))
		)
	)
const stale = () =>
	createError({ statusCode: 409, message: 'The review expired or DNS changed. Check again before applying.' })

export async function loadDnsSnapshot(apiKey, zoneId) {
	const zone = await cfCommand({ apiKey, command: 'zones get', zone: zoneId, cacheTtl: 0, fresh: true })
	if (!zone?.success || !zone.result?.name || zone.result.id !== zoneId)
		throw createError({ statusCode: 502, message: 'Couldn’t confirm this zone with Cloudflare.' })
	const name = dnsHost(zone.result.name)
	const list = await fetchAllDnsRecords({ apiKey, zoneId, cacheTtl: 0, fresh: true })
	if (!list?.success)
		throw createError({
			statusCode: 502,
			message: 'Couldn’t read the DNS records. Check the connection and try again.'
		})
	if (list.result.some((row) => !isCloudflareId(row?.id) || !inZone(dnsHost(row.name), name)))
		throw createError({ statusCode: 502, message: 'Cloudflare returned an unexpected record. Refresh the zone.' })
	return { name, records: list.result, partial: Boolean(list.partial), message: list.message }
}

export function saveDnsReview(event, zoneId, snapshot, records) {
	const changes = records.filter((item) => ['create', 'update'].includes(item.action))
	if (!changes.length || snapshot.partial || !mayApply(event)) return null
	const now = Date.now()
	for (const [id, review] of reviews) if (review.expires <= now) reviews.delete(id)
	while (reviews.size >= 128) reviews.delete(reviews.keys().next().value)
	const id = randomId()
	const expires = now + TTL
	reviews.set(id, {
		changes,
		expires,
		scope: dnsScope(event, zoneId),
		name: snapshot.name,
		version: version(snapshot.records)
	})
	return { id, expires }
}

export async function applyDnsReview(event, zoneId, body, execute) {
	if (!mayApply(event)) throw createError({ statusCode: 403, message: 'You have read-only access to these records.' })
	const { reviewId, keys } = body
	if (
		body.changes !== undefined ||
		typeof reviewId !== 'string' ||
		!Array.isArray(keys) ||
		!keys.length ||
		keys.length > 100 ||
		new Set(keys).size !== keys.length
	)
		throw createError({ statusCode: 400, message: 'Review and select the proposed changes first.' })
	const review = reviews.get(reviewId)
	if (!review || review.expires <= Date.now() || review.scope !== dnsScope(event, zoneId) || active.has(zoneId))
		throw stale()
	const changes = review.changes.filter((row) => keys.includes(row.key))
	if (changes.length !== keys.length) throw stale()
	active.add(zoneId)
	reviews.delete(reviewId)
	try {
		const fresh = await loadDnsSnapshot(event.context.cfToken, zoneId)
		if (
			fresh.partial ||
			fresh.name !== review.name ||
			version(fresh.records) !== review.version ||
			review.expires <= Date.now()
		)
			throw stale()
		// Selecting only some rows must still be safe (e.g. a chain of aliases).
		const checked = buildDnsPlan({
			existingRecords: fresh.records,
			proposedRecords: changes,
			zoneName: fresh.name
		}).records
		if (
			checked.length !== changes.length ||
			checked.some(
				(row, i) =>
					row.action !== changes[i].action ||
					row.content !== changes[i].content ||
					row.existingRecordId !== changes[i].existingRecordId
			)
		)
			throw stale()
		return await execute(changes)
	} finally {
		active.delete(zoneId)
	}
}
