// Loaded only in the test server process. Keep resolver requests off the network.
const originalFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
	const url = new URL(input.url || input)
	if (!['cloudflare-dns.com', 'dns.google'].includes(url.hostname)) return originalFetch(input, init)
	const name = url.searchParams.get('name')
	const type = url.searchParams.get('type')
	const host = name.split('.')[0]
	const answer = (Status, Answer = []) => Response.json({ Status, Answer })
	const record = (type, data, owner = name) => ({ type, name: owner + '.', data, TTL: 120 })
	if (name === 'example.com') {
		if (type === 'TXT') return answer(0, [record(16, '"google-site-verification=test"')])
		if (type === 'MX') return answer(0, [record(15, '10 smtp.google.com.')])
	}
	if (name === '_dmarc.example.com' && type === 'TXT') return answer(0, [record(16, '"v=DMARC1; p=none"')])
	if (name === 'bounce.example.com') {
		if (type === 'MX') return answer(0, [record(15, '10 feedback-smtp.eu-west-1.amazonses.com.')])
		if (type === 'TXT') return answer(0, [record(16, '"v=spf1 include:amazonses.com ~all"')])
	}
	if (name.includes('._domainkey.') && type === 'TXT') {
		const target =
			host === 'service'
				? 'missing.host.test'
				: host === 'mailer'
					? 'key.dkim.amazonses.com'
					: host.startsWith('sender')
						? 'key' + host.slice(6) + '.dkim.amazonses.com'
						: host + '.dkim.amazonses.com'
		const alias = record(5, target + '.')
		if (host === 'retired') return answer(3, [alias])
		if (host === 'unresponsive') return answer(2)
		const empty =
			host === 'mailer' ||
			(host.startsWith('sender') && Number(host.slice(6)) % 3 !== 0) ||
			(host === 'disagree' && url.hostname === 'dns.google')
		return answer(0, [alias, record(16, empty ? '"p="' : '"v=DKIM1; p=Zm9v" "YmFy"', target)])
	}
	if (['ftp', 'empty', 'slow', 'split', 'working', 'proxy', 'service'].includes(host)) {
		const alias = record(5, 'missing.host.test.')
		if (type === 'CNAME') return answer(0, [alias])
		if (host === 'slow') throw new DOMException('Timeout', 'AbortError')
		if (host === 'empty') return answer(0, [alias])
		if (host === 'working' || (host === 'split' && url.hostname === 'dns.google'))
			return answer(0, type === 'A' ? [alias, record(1, '192.0.2.1', 'missing.host.test')] : [alias])
		return answer(3, [alias])
	}
	return answer(0)
}
