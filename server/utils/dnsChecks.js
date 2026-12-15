import { isIP } from 'node:net'
import { dohQuery, RESOLVER_IDS, RESOLVERS } from './doh'
import { normaliseExpected, sameValues } from './dnsResolve'
import {
	dnsHost,
	dnsValue,
	indexRecords,
	inZone,
	isSelector,
	isSpf,
	isDmarc,
	mapWithConcurrency,
	normalizeRecordName
} from './dnsEditor'

const GOOGLE_MX = /^(?:smtp|(?:alt[1-4]\.)?aspmx\.l)\.google\.com$/
const SES_MX = /^feedback-smtp\.[a-z0-9-]+\.amazonses\.com$/
const SES_KEY = /\.dkim(?:\.[a-z0-9-]+)?\.amazonses\.com$/
const MAX_QUERIES = 12
const MAX_FINDINGS = 60
const shown = (list) =>
	list.slice(0, 8).map((value) => (String(value).length > 1024 ? String(value).slice(0, 1024) + '…' : String(value)))
const rrValue = (r) => (r.type === 'MX' ? `${r.priority} ${dnsValue('MX', r.content)}` : dnsValue(r.type, r.content))
const values = (list) => [...new Set(list)].sort()
const valueOfAnswer = (type, v) => (type === 'MX' ? normaliseExpected(type, v) : dnsValue(type, v))

// A TXT lookup at the original selector returns the CNAME and the provider's
// answer together. Inspect only that chain, never an unrelated TXT or a URL.
function selectorKey(response, alias) {
	if (response.status === 'NXDOMAIN') return 'Destination missing'
	const visited = new Set()
	let owner = dnsHost(alias.data)
	while (owner && visited.size < 12 && !visited.has(owner)) {
		visited.add(owner)
		const rows = response.answers.filter((row) => dnsHost(row.name) === owner)
		const next = rows.find((row) => row.type === 'CNAME')
		if (next) {
			owner = dnsHost(next.data)
			continue
		}
		const keys = rows.filter((row) => row.type === 'TXT')
		if (!keys.length) return 'No TXT'
		if (keys.length > 1) return 'Multiple TXT records'
		const value = dnsValue('TXT', keys[0].data).trim()
		if (!value) return 'Empty key'
		const match = /(?:^|;)\s*p\s*=\s*([^;]*)/i.exec(value)
		if (!match) return 'Missing p tag'
		const key = match[1].replace(/\s+/g, '')
		if (!key) return 'Empty key'
		return /^[a-z0-9+/]+={0,2}$/i.test(key) ? 'Key present' : 'Invalid p tag'
	}
	return 'Unconfirmed'
}

function selectorVerdict(job, answers) {
	const [a, b] = answers.map((r) => r.selectorKey)
	if (!a || a !== b || a === 'Unconfirmed')
		return {
			level: 'unknown',
			detail: 'The alias matches, but the resolvers could not confirm the same DKIM key status. Recheck before editing.'
		}
	if (a === 'Key present')
		return {
			level: 'ok',
			detail: 'Both resolvers found a public key through the alias. Check a signed message to confirm use.'
		}
	if (a === 'Empty key' && SES_KEY.test(job.expected[0]))
		return {
			level: 'info',
			detail: 'SES currently returns an empty key for this selector. This can be normal during rotation. Check the identity in SES before changing it.'
		}
	if (a === 'Empty key')
		return {
			level: 'info',
			detail: 'The selector currently has an empty key. Check rotation and recent signed mail with the provider.'
		}
	if (a === 'Destination missing')
		return {
			level: 'warning',
			detail: 'The DKIM alias is published, but both resolvers report a missing destination. Confirm the selector with your mail provider.'
		}
	return {
		level: 'warning',
		detail: 'The alias matches but the destination did not return one DKIM key. Check the selector with your mail provider.'
	}
}

// DNS data is evidence only. No resolver, URL, host outside this zone, or command is
// supplied by a model or followed from a TXT value.
async function readPublic(query, name, type, resolver) {
	const source = RESOLVERS[resolver].label
	const selector = type === 'CNAME' && isSelector(name)
	const response = await query({ resolver, name, type: selector ? 'TXT' : type, timeoutMs: 2300 }).catch(() => null)
	if (
		!response?.ok ||
		response.truncated ||
		!['NOERROR', 'NXDOMAIN'].includes(response.status) ||
		!Array.isArray(response.answers)
	) {
		return {
			source,
			unknown: true,
			status: response?.truncated ? 'Truncated' : response?.status || 'No response',
			values: []
		}
	}
	const answers = response.answers.filter((r) => dnsHost(r.name) === name && r.type === type)
	const alias = response.answers.find((r) => r.type === 'CNAME' && dnsHost(r.name) === name)
	const result = values(answers.map((r) => valueOfAnswer(type, r.data)))
	if (type !== 'CNAME' && alias && !result.length)
		return { source, unknown: true, status: 'Alias', values: [alias.data] }
	return {
		source,
		selectorKey: selector && alias ? selectorKey(response, alias) : undefined,
		status: result.length ? 'Answered' : response.status === 'NXDOMAIN' ? 'NXDOMAIN' : 'No data',
		values: result
	}
}

function publicVerdict(job, answers, partial) {
	const { expected, requested, indirect } = job
	const usable = answers.filter((a) => !a.unknown)
	if (indirect)
		return {
			level: 'info',
			detail: 'Proxying or CNAME flattening can hide the target. Public answers cannot confirm the origin.'
		}
	if (!usable.length) return { level: 'unknown', detail: 'Neither resolver gave a usable answer. Check again later.' }
	if (usable.length < answers.length)
		return { level: 'unknown', detail: 'Only one resolver answered. Check propagation again later.' }
	if (usable[0].status !== usable[1].status || !sameValues(usable[0].values, usable[1].values))
		return {
			level: 'warning',
			detail: 'Resolvers disagree. Compare caches and authoritative answers before editing.'
		}
	const actual = usable[0].values
	if (partial)
		return {
			level: 'unknown',
			detail: 'The Cloudflare list is incomplete. Public answers are shown for reference.'
		}
	if (requested.some((value) => !expected.includes(value)) && sameValues(actual, expected))
		return { level: 'info', detail: 'The requested value is not public yet.' }
	if (requested.length && !requested.every((value) => actual.includes(value)))
		return {
			level: 'warning',
			detail: 'Both public answers lack the requested value. Check propagation before editing.'
		}
	if (!actual.length && !expected.length)
		return { level: 'info', detail: 'No matching records in Cloudflare or either public answer.' }
	if (!sameValues(actual, expected))
		return {
			level: 'warning',
			detail: 'Public DNS differs from Cloudflare. Check delegation and cached answers before editing.'
		}
	if (job.type === 'CNAME' && isSelector(job.name) && expected.length === 1) return selectorVerdict(job, answers)
	return { level: 'ok', detail: 'Both public resolvers match Cloudflare.' }
}

// Ask for addresses of the original in-zone name. A resolver follows the
// CNAME chain, but this server never queries or connects to its destination.
async function checkAliasAddresses(job, query) {
	const [target] = job.expected
	const answers = await Promise.all(
		RESOLVER_IDS.map(async (resolver) => {
			const replies = await Promise.all(
				['A', 'AAAA'].map(async (type) => {
					const answer = await query({ resolver, name: job.name, type, timeoutMs: 2300 }).catch(() => null)
					if (
						!answer?.ok ||
						answer.truncated ||
						!['NOERROR', 'NXDOMAIN'].includes(answer.status) ||
						!Array.isArray(answer.answers)
					)
						return answer?.truncated ? 'Truncated' : answer?.status || 'No response'
					const chain = new Map(
						answer.answers
							.filter((row) => row.type === 'CNAME')
							.map((row) => [dnsHost(row.name), dnsHost(row.data)])
					)
					if (chain.get(job.name) !== target) return 'Unconfirmed'
					let final = target
					for (let i = 0; i < 16 && chain.has(final); i++) final = chain.get(final)
					if (chain.has(final)) return 'Unknown'
					if (answer.status === 'NXDOMAIN') return 'NXDOMAIN'
					return answer.answers.some(
						(row) =>
							row.type === type &&
							dnsHost(row.name) === final &&
							isIP(row.data) === (type === 'A' ? 4 : 6)
					)
						? 'Address'
						: 'No address'
				})
			)
			return { source: RESOLVERS[resolver].label, status: `A · ${replies[0]}, AAAA · ${replies[1]}`, replies }
		})
	)
	const statuses = answers.flatMap((a) => a.replies)
	let level = 'unknown'
	let detail = 'The resolvers could not confirm the target consistently. Check again before editing.'
	if (statuses.includes('No response')) detail = 'An address lookup did not return a response. Check again later.'
	else if (statuses.every((value) => value === 'NXDOMAIN')) {
		level = 'warning'
		detail =
			'The alias is published, but both resolvers report that its destination does not exist (NXDOMAIN). Confirm the target with your host.'
	} else if (statuses.every((value) => value === 'No address')) {
		level = 'info'
		detail =
			'The alias is published but returned no A or AAAA addresses. Check whether this service needs an address.'
	} else if (
		answers.every((a) => a.replies.includes('Address') && sameValues(a.replies, answers[0].replies)) &&
		statuses.every((value) => ['Address', 'No address'].includes(value))
	) {
		level = 'ok'
		detail = 'Both resolvers found an address through the alias. This does not test the service.'
	}
	return { level, detail, answers: answers.map(({ source, status }) => ({ source, status })) }
}

export async function inspectDns({
	zone,
	records,
	tools,
	targets = [],
	partial = false,
	query = dohQuery,
	publicLimit = MAX_QUERIES
}) {
	const byName = indexRecords(records)
	const at = (name, type) => (byName.get(name) || []).filter((r) => r.type === type)
	const findings = []
	const jobs = new Map()
	const total = { warning: 0, unknown: 0, info: 0, ok: 0 }
	const add = (level, title, detail, name, type, rows = []) => {
		if (partial && level === 'ok') level = 'unknown'
		total[level]++
		const item = {
			level,
			title,
			detail,
			name,
			type,
			values: shown(rows.map(rrValue)),
			recordId: rows.length === 1 ? rows[0].id : undefined
		}
		if (findings.length < MAX_FINDINGS) findings.push(item)
		else if (level === 'warning') {
			const index = findings.findIndex((i) => i.level !== 'warning')
			if (index !== -1) findings[index] = item
		}
	}
	const schedule = (name, type, requested) => {
		if (!inZone(name, zone) || normalizeRecordName(name, zone) !== name) return
		const key = `${type} ${name}`
		if (!jobs.has(key)) {
			const rows = at(name, type)
			const indirect =
				['A', 'AAAA', 'CNAME'].includes(type) &&
				((byName.get(name) || []).some((r) => r.proxied || r.settings?.flatten_cname) ||
					(type === 'CNAME' && name === zone))
			jobs.set(key, { name, type, indirect, requested: [], expected: values(rows.map(rrValue)) })
		}
		if (requested) jobs.get(key).requested.push(requested)
	}
	for (const target of targets) schedule(target.name, target.type, target.content ? rrValue(target) : null)
	const full = tools.includes('zone')
	const email = full || tools.includes('email')
	const checkAliases = full || tools.includes('aliases')
	const mx = at(zone, 'MX')
	const google = mx.filter((r) => GOOGLE_MX.test(dnsHost(r.content)))
	const absent = (title, detail, name, type) => {
		if (partial)
			add(
				'unknown',
				'Incomplete record list',
				'The record list is incomplete. Refresh before making changes.',
				name,
				type
			)
		else add('info', title, detail, name, type)
	}
	const checkSpf = (owner, provider = '') => {
		const policies = at(owner, 'TXT').filter((r) => isSpf(r.content))
		schedule(owner, 'TXT')
		if (!policies.length)
			return absent(
				'No SPF record in Cloudflare',
				provider === 'SES'
					? 'Confirm the custom MAIL FROM domain and paste its SPF instructions from SES.'
					: 'If this name sends mail, confirm all senders before adding a single SPF policy.',
				owner,
				'TXT'
			)
		if (policies.length > 1)
			return add(
				'warning',
				'Multiple SPF policies',
				'Combine the authorised senders in one policy at this name.',
				owner,
				'TXT',
				policies
			)
		const policy = dnsValue('TXT', policies[0].content)
		const includes = /\binclude:_spf\.google\.com(?:\s|$)/i.test(policy)
		if (/(?:^|\s)\+?all(?:\s|$)/i.test(policy))
			add(
				'warning',
				'SPF allows every sender',
				'Review the all mechanism with your mail provider.',
				owner,
				'TXT',
				policies
			)
		else if (provider === 'SES' && !/\binclude:amazonses\.com(?:\s|$)/i.test(policy))
			add(
				'info',
				'Check SES authorisation',
				'No direct SES include. Check redirects and nested includes with SES.',
				owner,
				'TXT',
				policies
			)
		else
			add(
				'ok',
				'One SPF policy',
				includes
					? 'Includes Google. Confirm any other services that send as this name.'
					: 'Check this policy against your sending services. Includes and redirects are not expanded.',
				owner,
				'TXT',
				policies
			)
	}
	if (email) {
		schedule(zone, 'MX')
		if (!mx.length)
			absent(
				'No root MX records',
				'If you receive mail here, get the MX hosts and priorities from your provider.',
				zone,
				'MX'
			)
		else if (mx.some((r) => r.content === '.'))
			add(
				mx.length > 1 ? 'warning' : 'info',
				'Null MX',
				mx.length > 1
					? 'A null MX conflicts with other mail routes.'
					: 'This domain explicitly declines incoming mail.',
				zone,
				'MX',
				mx
			)
		else if (google.length)
			add(
				'info',
				'Google Workspace MX',
				google.length === mx.length
					? 'Google handles incoming mail. MX records alone cannot identify your outgoing senders.'
					: 'Other MX hosts are also present. Confirm the intended mail routing.',
				zone,
				'MX',
				mx
			)
		else add('info', 'Incoming mail', 'Check the hosts and priorities against your mail provider.', zone, 'MX', mx)
		checkSpf(zone)
		const dmarcName = `_dmarc.${zone}`
		const dmarc = at(dmarcName, 'TXT').filter((r) => isDmarc(r.content))
		schedule(dmarcName, 'TXT')
		const mode = /;\s*p=(none|quarantine|reject)\s*(?:;|$)/i
			.exec(dnsValue('TXT', dmarc[0]?.content))?.[1]
			?.toLowerCase()
		if (!dmarc.length)
			absent(
				'No DMARC policy in Cloudflare',
				'Confirm SPF and DKIM alignment before choosing a policy.',
				dmarcName,
				'TXT'
			)
		else if (!mode || dmarc.length > 1)
			add('warning', 'Check DMARC', 'Publish one policy with a valid p tag.', dmarcName, 'TXT', dmarc)
		else
			add(
				mode === 'none' ? 'info' : 'ok',
				`DMARC · ${mode}`,
				mode === 'none'
					? 'Monitoring only. Check alignment before enforcing a policy.'
					: 'Check alignment in the headers of a delivered message.',
				dmarcName,
				'TXT',
				dmarc
			)
		const selector = `google._domainkey.${zone}`
		if (google.length && !byName.has(selector)) {
			schedule(selector, 'TXT')
			absent(
				'Google DKIM selector unconfirmed',
				'No key at the default selector in this list. Check the selector and public key in Google Admin.',
				selector,
				'TXT'
			)
		}
		let selectors = 0
		const senders = new Set([zone])
		for (const [name, rows] of byName) {
			const senderMx = rows.filter((r) => r.type === 'MX' && SES_MX.test(dnsHost(r.content)))
			if (senderMx.length) {
				schedule(name, 'MX')
				const issue = at(name, 'MX').length !== 1 || name === zone
				add(
					issue ? 'warning' : 'info',
					'Amazon SES · MAIL FROM',
					issue
						? 'Confirm the dedicated subdomain and single MX in SES.'
						: 'Check the region in SES. This sender uses its own SPF scope.',
					name,
					'MX',
					senderMx
				)
			}
			if (!senders.has(name) && (senderMx.length || rows.some((r) => r.type === 'TXT' && isSpf(r.content)))) {
				senders.add(name)
				checkSpf(name, senderMx.length ? 'SES' : '')
			}
			if (!isSelector(name)) continue
			const keys = rows.filter((r) => ['TXT', 'CNAME'].includes(r.type))
			if (!keys.length) continue
			selectors++
			const ses = keys.some((r) => r.type === 'CNAME' && SES_KEY.test(dnsHost(r.content)))
			const sendgrid = keys.some((r) => r.type === 'CNAME' && dnsHost(r.content).endsWith('.sendgrid.net'))
			const problem =
				keys.length > 1 ||
				keys.some(
					(r) => r.proxied || (r.type === 'TXT' && !/(?:^|;)\s*p=\s*[^;\s]/i.test(dnsValue('TXT', r.content)))
				)
			add(
				problem ? 'warning' : 'info',
				ses
					? 'Amazon SES · DKIM'
					: sendgrid
						? 'SendGrid · DKIM'
						: name === selector
							? 'Google selector · DKIM'
							: 'DKIM selector',
				problem
					? 'Check for duplicate keys, an empty p tag or a proxied alias. Use the provider’s exact DNS-only record.'
					: 'A selector is configured. Verify the signature in a delivered message.',
				name,
				keys[0].type,
				keys
			)
			schedule(name, keys[0].type)
		}
		if (!google.length && !selectors)
			absent(
				'DKIM selector unknown',
				'Get the selector and key from your sending service. DNS alone cannot tell which selector is used.',
				zone,
				'TXT'
			)
	}
	const focus = new Set(targets.map((t) => t.name))
	for (const [name, rows] of byName) {
		if (!checkAliases && !focus.has(name) && !(email && rows.some((r) => r.type === 'MX'))) continue
		for (const r of rows) {
			if (r.type !== 'MX' && r.type !== 'CNAME') continue
			if (r.type === 'CNAME' && !checkAliases && !focus.has(name)) continue
			const target = dnsHost(r.content)
			const hosts = byName.get(target) || []
			if (r.type === 'MX') {
				if (hosts.some((rr) => rr.proxied || rr.type === 'CNAME'))
					add(
						'warning',
						'Check the MX target',
						'Mail needs an address record with proxying off. Check the target host.',
						name,
						'MX',
						[r]
					)
				if (inZone(target, zone)) schedule(target, 'A')
				continue
			}
			schedule(name, 'CNAME')
			if (
				rows.some(
					(other) =>
						other !== r &&
						(['CNAME', 'AAAA', 'A', 'NS'].includes(other.type) ||
							(name !== zone && !r.proxied && !r.settings?.flatten_cname))
				)
			)
				add(
					'warning',
					'Conflicting alias',
					'Check the other records at this name before changing the alias.',
					name,
					'CNAME',
					rows
				)
			if (r.proxied || r.settings?.flatten_cname) continue
			const visited = new Set([name])
			let next = target
			while (inZone(next, zone) && visited.size <= 20) {
				if (visited.has(next)) {
					add('warning', 'Alias loop', 'Point the alias at a host outside this loop.', name, 'CNAME', [r])
					break
				}
				visited.add(next)
				const dest = byName.get(next) || []
				const alias = dest.find((rr) => rr.type === 'CNAME')
				if (alias) {
					next = dnsHost(alias.content)
					continue
				}
				if (!dest.some((rr) => ['A', 'AAAA'].includes(rr.type)))
					add(
						'unknown',
						'Alias target needs checking',
						`No address for ${next} in the loaded records. A wildcard or delegation may answer publicly.`,
						name,
						'CNAME',
						[r]
					)
				for (const type of ['A', 'AAAA'])
					if (!dest.length || dest.some((rr) => rr.type === type)) schedule(next, type)
				break
			}
			if (visited.size > 20)
				add(
					'unknown',
					'Long alias chain',
					'Stopped after 20 aliases. Check the final target separately.',
					name,
					'CNAME',
					[r]
				)
		}
	}
	if (full) for (const type of ['A', 'AAAA']) if (at(zone, type).length) schedule(zone, type)
	// Only query a sample publicly. The local checks above use the entire zone.
	// Keep direct requests first. Leave room for DNS-only aliases even in
	// zones with many sender subdomains and DKIM selectors.
	const priority = (job) => {
		if (focus.has(job.name)) return 0
		if (job.name === zone || job.name === '_dmarc.' + zone) return 1
		if (
			job.type === 'CNAME' &&
			!job.indirect &&
			!job.name.includes('_') &&
			job.expected.length &&
			!inZone(job.expected[0], zone)
		)
			return 2
		if (email && job.type === 'CNAME' && !job.indirect && isSelector(job.name) && SES_KEY.test(job.expected[0]))
			return 2
		return job.indirect ? 4 : 3
	}
	const selected = [...jobs.values()]
		.sort((a, b) => priority(a) - priority(b))
		.slice(0, Math.min(publicLimit, MAX_QUERIES))
	const checks = await mapWithConcurrency(selected, 3, async (job) => {
		const answers = await Promise.all(RESOLVER_IDS.map((id) => readPublic(query, job.name, job.type, id)))
		return {
			name: job.name,
			type: job.type,
			configured: shown(job.expected),
			count: job.expected.length,
			recordId: at(job.name, job.type).length === 1 ? at(job.name, job.type)[0].id : undefined,
			...publicVerdict(job, answers, partial),
			answers: answers.map((a) => ({ ...a, count: a.values.length, values: shown(a.values) }))
		}
	})
	// Follow up only on observed, matching host aliases. Selectors, verification
	// aliases and proxied/flattened records are not expected to expose addresses.
	const hosts = checks.filter(
		(item) =>
			item.type === 'CNAME' &&
			item.level === 'ok' &&
			item.count === 1 &&
			!item.name.split('.').some((label) => label.startsWith('_')) &&
			!inZone(item.configured[0], zone) &&
			!item.configured[0].endsWith('.dkim.amazonses.com')
	)
	await mapWithConcurrency(hosts.slice(0, 3), 2, async (item) => {
		item.addresses = await checkAliasAddresses({ name: item.name, expected: item.configured }, query)
		item.level = item.addresses.level
		item.detail = item.addresses.detail
	})
	for (const item of hosts.slice(3)) item.detail = 'The alias matches. Use Check record to test its destination.'
	const rank = { warning: 0, unknown: 1, info: 2, ok: 3 }
	if (!findings.length && !checks.length && checkAliases && !partial)
		add('info', 'No aliases in Cloudflare', 'No CNAME records in this zone.', zone, 'CNAME')
	findings.sort((a, b) => rank[a.level] - rank[b.level])
	checks.sort((a, b) => rank[a.level] - rank[b.level])
	return {
		findings,
		checks,
		omittedChecks: jobs.size - selected.length,
		omittedFindings: Object.values(total).reduce((a, b) => a + b, 0) - findings.length
	}
}
