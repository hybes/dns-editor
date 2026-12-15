import { readJsonBody } from '../../utils/readJsonBody'
import { buildDnsPlan, isSpf, isDmarc } from '../../utils/dnsEditor'
import { inspectDns } from '../../utils/dnsChecks'
import { readDnsTask } from '../../utils/dnsTasks'
import { loadDnsSnapshot, saveDnsReview } from '../../utils/dnsReviews'
import { readId } from '../../utils/ids'
import { limitAttempts } from '../../utils/rateLimit'

export default defineEventHandler(async (event) => {
	const body = await readJsonBody(event)
	const zoneId = readId(body.currZone, 'Zone ID')
	limitAttempts(`dns-check:${event.context.user.id}`, { limit: 30, windowMs: 60000 })
	const snapshot = await loadDnsSnapshot(event.context.cfToken, zoneId)
	const { name: zoneName, records: existingRecords, partial } = snapshot
	const task = await readDnsTask(body, zoneName, useRuntimeConfig(event))
	const plan = buildDnsPlan({ existingRecords, zoneName, proposedRecords: task.proposed, warnings: task.warnings })
	const tools = [...task.tools]
	const inspection = await inspectDns({
		zone: zoneName,
		records: existingRecords,
		tools,
		targets: [...task.targets, ...plan.records],
		partial
	})
	if (partial) plan.warnings.unshift(snapshot.message || 'Some records did not load. Check again before editing.')
	for (const item of plan.records) {
		if (!['create', 'update'].includes(item.action)) continue
		const check = inspection.checks.find((c) => c.name === item.name && c.type === item.type)
		const policy = item.type === 'TXT' && (isSpf(item.content) ? isSpf : isDmarc(item.content) ? isDmarc : null)
		if (partial) {
			item.action = 'unknown'
			item.reason = 'The record list is incomplete.'
		} else if (
			item.action === 'create' &&
			check?.answers.some((a) =>
				a.values.some(
					(v) =>
						v === (item.type === 'MX' ? `${item.priority} ${item.content}` : item.content) ||
						(policy && policy(v))
				)
			)
		) {
			item.action = 'conflict'
			item.reason =
				'A public resolver already sees this record or policy. Check delegation and cached answers before adding it.'
		}
	}
	const { records, warnings } = plan
	const review = saveDnsReview(event, zoneId, snapshot, records)
	return {
		success: true,
		result: {
			zoneName,
			recordCount: existingRecords.length,
			checkedAt: Date.now(),
			partial,
			tools,
			records,
			warnings,
			review,
			...inspection
		}
	}
})
