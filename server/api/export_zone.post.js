import { createError } from 'h3'
import { readJsonBody } from '../utils/readJsonBody'
import { cfCommand } from '../utils/cfCommand'
import { readId } from '../utils/ids'

// Returns the zone's DNS records as a BIND zone file (Cloudflare's native export).
export default defineEventHandler(async (event) => {
	try {
		const body = await readJsonBody(event)

		if (!body.apiKey) {
			throw createError({ statusCode: 400, message: 'API key is required' })
		}
		const zoneId = readId(body.currZone, 'Zone ID')

		const result = await cfCommand({ apiKey: body.apiKey, command: 'dns records export', zone: zoneId })

		// A BIND file is UTF-8 even when Cloudflare labels it as a binary download.
		const { text, base64 } = result.result || {}
		const zoneFile = typeof base64 === 'string' ? Buffer.from(base64, 'base64').toString('utf8') : text
		if (!result.success || typeof zoneFile !== 'string') {
			throw createError({
				statusCode: 502,
				message: result.errors?.[0]?.message || 'Cloudflare didn’t return the zone file'
			})
		}

		return { success: true, result: { zoneFile } }
	} catch (error) {
		if (error?.statusCode) throw error
		throw createError({
			statusCode: 500,
			cause: error,
			message: `Couldn’t export the zone file: ${error?.message || 'unknown error'}`
		})
	}
})
