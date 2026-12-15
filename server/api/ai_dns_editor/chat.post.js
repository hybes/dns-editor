import { readJsonBody } from '../../utils/readJsonBody'
import { readId } from '../../utils/ids'
import { limitAttempts } from '../../utils/rateLimit'
import { chatWithDns } from '../../utils/dnsAssistant'

export default defineEventHandler(async (event) => {
	const body = await readJsonBody(event)
	const zoneId = readId(body.currZone, 'Zone ID')
	limitAttempts(`dns-chat:${event.context.user.id}`, { limit: 10, windowMs: 60_000 })
	return { success: true, result: await chatWithDns(event, zoneId, body, useRuntimeConfig(event)) }
})
