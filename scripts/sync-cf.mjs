#!/usr/bin/env node
// Builds server/cf/catalogue.json, the list of cf commands this app can run, from the
// cloudflare/cf source at a release tag.
//
//   npm run cf:sync                  latest cf release on npm
//   npm run cf:sync -- 1.0.0  a specific release
//
// cf schema provides the wire names for path and query parameters. The generated command
// files supply the remaining details for headers, body fields, files and validation.

import JSON5 from 'json5'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = 'https://github.com/cloudflare/cf'
const SEARCH_KEYWORDS = 'packages/cli/src/commands/cli/search-keywords.ts'
const GENERATED = 'packages/cli/src/commands/_generated'
const OUTPUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'cf', 'catalogue.json')

const run = (command, args, options = {}) =>
	execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim()

const version = process.argv[2] || run('npm', ['view', 'cf', 'version'])
if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) throw new Error(`Not a cf version: ${version}`)

// --- Source -------------------------------------------------------------------------------

const checkout = mkdtempSync(join(tmpdir(), 'cf-sync-'))
process.on('exit', () => rmSync(checkout, { recursive: true, force: true }))

console.log(`Fetching cf@${version} from ${REPO}…`)
run('git', [
	'clone',
	'--quiet',
	'--depth',
	'1',
	'--branch',
	`cf@${version}`,
	'--filter=blob:none',
	'--sparse',
	REPO,
	checkout
])
run('git', ['-C', checkout, 'sparse-checkout', 'set', GENERATED, dirname(SEARCH_KEYWORDS)])

const generated = join(checkout, GENERATED)
const readJson = (file) => JSON.parse(readFileSync(join(generated, '_meta', file), 'utf8'))
const meta = readJson('commands.json')
const { schemas } = readJson('schemas.json')
// --- A small reader for cf's generated TypeScript -----------------------------------------
// The files are machine-written and regular, so matching brackets while skipping strings,
// template literals and comments is enough; no TypeScript parser is needed.

const CLOSE = { '{': '}', '(': ')', '[': ']' }

// Index just past the string, template literal or comment starting at `i`, or -1.
const skipQuoted = (src, i) => {
	const char = src[i]
	if (char === '/' && src[i + 1] === '/') return src.indexOf('\n', i) + 1 || src.length
	if (char === '/' && src[i + 1] === '*') return src.indexOf('*/', i + 2) + 2
	if (char !== '"' && char !== "'" && char !== '`') return -1
	let j = i + 1
	while (j < src.length) {
		if (src[j] === '\\') {
			j += 2
			continue
		}
		if (src[j] === char) return j + 1
		if (char === '`' && src[j] === '$' && src[j + 1] === '{') {
			j = matchBracket(src, j + 1) + 1
			continue
		}
		j++
	}
	throw new Error('Unterminated string')
}

// Index of the bracket that closes the one at `open`.
function matchBracket(src, open) {
	const stack = [CLOSE[src[open]]]
	let i = open + 1
	while (i < src.length) {
		const skipped = skipQuoted(src, i)
		if (skipped !== -1) {
			i = skipped
			continue
		}
		const char = src[i]
		if (CLOSE[char]) stack.push(CLOSE[char])
		else if (char === stack[stack.length - 1]) {
			stack.pop()
			if (!stack.length) return i
		}
		i++
	}
	throw new Error('Unbalanced brackets')
}

// Splits `src` on commas that aren't inside brackets or strings.
const splitTopLevel = (src) => {
	const parts = []
	let start = 0
	let i = 0
	while (i < src.length) {
		const skipped = skipQuoted(src, i)
		if (skipped !== -1) {
			i = skipped
			continue
		}
		if (CLOSE[src[i]]) {
			i = matchBracket(src, i) + 1
			continue
		}
		if (src[i] === ',') {
			parts.push(src.slice(start, i))
			start = i + 1
		}
		i++
	}
	parts.push(src.slice(start))
	return parts.map((part) => part.trim()).filter(Boolean)
}

// The `{...}` that follows `marker`, as source text without the braces.
const objectAfter = (src, marker, from = 0) => {
	const at = src.indexOf(marker, from)
	if (at === -1) return null
	const open = src.indexOf('{', at + marker.length - 1)
	return src.slice(open + 1, matchBracket(src, open))
}

// Reads `key: value` pairs from object literal source. Keys come back unquoted.
const entries = (body) =>
	splitTopLevel(body).map((part) => {
		const match = /^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z_$][\w$]*)\s*:\s*([\s\S]*)$/.exec(part)
		if (!match) return { spread: part }
		const key = /^["']/.test(match[1]) ? JSON.parse(`"${match[1].slice(1, -1)}"`) : match[1]
		return { key, value: match[2].trim() }
	})

// cf's catalogue spells some flags in camelCase (dateRange) while the CLI and its generated
// code use kebab-case (date-range), so names are compared in this form.
const norm = (name) =>
	String(name)
		.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
		.replace(/_/g, '-')
		.toLowerCase()

// The flag an expression reads, e.g. argv["name-exact"] or argv.file.
const flagIn = (expression) => {
	const quoted = /argv\[\s*"([^"]+)"\s*\]/.exec(expression)
	if (quoted) return quoted[1]
	const dotted = /argv\.([A-Za-z_$][\w$]*)/.exec(expression)
	return dotted ? dotted[1] : null
}

// How cf turns the flag's text into the value it sends.
const formatOf = (expression) => {
	if (expression.includes('parseObjectArray(')) return 'objects'
	if (expression.includes('parseJsonMap(')) return 'map'
	if (expression.includes('parseNestedArray(')) return 'arrays'
	if (expression.includes('parseScalarValue(')) return 'scalar'
	return undefined
}

// Body literal → [{ flag, key: ['value', 'pool_id'], format }]. Constants and unrecognised
// entries are reported so a new generator pattern doesn't go unnoticed.
const bodyFields = (body, warnings, prefix = []) =>
	entries(body).flatMap(({ key, value, spread }) => {
		if (spread) {
			warnings.push(`body spread: ${spread.slice(0, 60)}`)
			return []
		}
		if (value.startsWith('{')) return bodyFields(value.slice(1, -1), warnings, [...prefix, key])
		const flag = flagIn(value)
		if (!flag) {
			warnings.push(`body constant: ${key}`)
			return []
		}
		const nullable = /parseObjectArray\([\s\S]*?,\s*true,?\s*\)/.test(value)
		return [{ flag, key: [...prefix, key], format: formatOf(value), nullable }]
	})

// A double-quoted TypeScript string's value. JS allows escapes JSON doesn't, such as \`.
const readString = (literal) => JSON.parse(literal.replace(/\\(?=[`$'])/g, ''))

// The yargs .option() and .positional() names as the CLI spells them, with the details the
// catalogue leaves out.
const builderInputs = (src) => {
	const found = []
	const pattern = /\.(option|positional)\(\s*"([^"]+)"\s*,\s*\{/g
	for (let match = pattern.exec(src); match; match = pattern.exec(src)) {
		const open = match.index + match[0].length - 1
		const body = src.slice(open + 1, matchBracket(src, open))
		const type = /\btype:\s*"(\w+)"/.exec(body)?.[1]
		const description = /\bdescription:\s*("(?:[^"\\]|\\.)*")/.exec(body)?.[1]
		const choices = /\bchoices:\s*(\[[^\]]*\])/.exec(body)?.[1]
		found.push({
			name: match[2],
			positional: match[1] === 'positional',
			array: /\barray:\s*true/.test(body),
			...(type && { type }),
			...(description && { description: readString(description) }),
			...(choices && { enum: JSON5.parse(choices) })
		})
	}
	return found
}

// yargs rules between flags: .conflicts(a, [b]) (a can't be used with b), .implies(a, [b])
// (a needs b), and cf's .check() groups (setting any flag in a group needs all its required
// ones). Returns { conflicts, implies, groups } with only the kinds the command has.
const flagRules = (src) => {
	const rules = {}
	for (const kind of ['conflicts', 'implies']) {
		const pattern = new RegExp(`\\.${kind}\\(\\s*"([^"]+)"\\s*,\\s*\\[([^\\]]*)\\]`, 'g')
		const found = [...src.matchAll(pattern)].map((match) => [
			match[1],
			JSON.parse(`[${match[2].replace(/,\s*$/, '')}]`)
		])
		if (found.length) rules[kind] = found
	}
	const groups = []
	for (const match of src.matchAll(/\.check\(/g)) {
		const open = src.indexOf('(', match.index)
		const body = src.slice(open, matchBracket(src, open))
		const list = (name) => {
			const found = new RegExp(`const ${name} = (\\[[^\\]]*\\])`).exec(body)?.[1]
			return found ? JSON.parse(found.replace(/,\s*\]$/, ']')) : null
		}
		const when = list('groupSet')
		const require = list('missing')
		const prefix = /when any --([^*]+)-\* flag/.exec(body)?.[1]
		if (when && require) groups.push({ when, require, ...(prefix && { prefix }) })
	}
	if (groups.length) rules.groups = groups
	return rules
}

const keywordSource = readFileSync(join(checkout, SEARCH_KEYWORDS), 'utf8')
const keywords = JSON5.parse(`{${objectAfter(keywordSource, ' = {')}}`)
const searchSettings = (command) => {
	const terms = [...(command.search?.keywords || []), ...(keywords[command.command] || [])]
	return {
		...(command.hideCommand && { hidden: true }),
		...(command.search?.exclude && { excludeFromSearch: true }),
		...(terms.length && { keywords: terms })
	}
}

// --- Per command --------------------------------------------------------------------------

const scopeOf = (apiPath) => {
	if (apiPath.startsWith('/{account_or_zone}/')) return 'accountOrZone'
	if (apiPath.startsWith('/zones/{zone_id}')) return 'zone'
	if (/^\/accounts\/\{account_id\w*\}/.test(apiPath)) return 'account'
	return 'none'
}

const describeInput = (item) => {
	const clean = { type: item.type || 'string' }
	if (item.required) clean.required = true
	if (item.description) clean.description = item.description
	if (item.enum?.length) clean.enum = item.enum
	if (item.default !== undefined) clean.default = item.default
	if (item.alias) clean.alias = item.alias
	return clean
}

// Flags the console handles itself rather than as fields, unless the request reads them.
const CONTROL_FLAGS = new Set(['dry-run', 'body', 'force', 'help', 'file', 'text'])
// How the spec marks a path value whose slashes are sent as they are: "Slashes (`/`) within
// the key MUST be sent literally".
const LITERAL_SLASHES = /\bslashes\b[\s\S]*?\bmust be sent literally\b/i

const warningsByCommand = {}

const readCommand = (command) => {
	const name = command.command.replace(/^cf /, '')
	const warnings = []
	const stem = join(generated, ...command.fullPath)
	const file = [`${stem}.ts`, join(stem, 'index.ts')].find((candidate) => existsSync(candidate))
	const src = file ? readFileSync(file, 'utf8') : ''

	const entry = {
		command: name,
		summary: command.summary || command.description?.split('\n')[0] || '',
		description: command.description || '',
		category: command.category,
		method: command.httpMethod,
		path: command.apiPath,
		scope: scopeOf(command.apiPath),
		bodyKind: command.hasRequestBody ? 'json' : 'none',
		...searchSettings(command)
	}

	// Every input the command takes, keyed by normalised name. The builder's spelling wins,
	// since it's what the CLI accepts; the catalogue's details win, since they're fuller.
	const inputs = new Map()
	for (const item of builderInputs(src)) {
		inputs.set(norm(item.name), {
			name: item.name,
			...describeInput(item),
			...(item.positional && { positional: true }),
			...(item.array && { array: true })
		})
	}
	const withDetails = (item, extra) => {
		const key = norm(item.name)
		const current = inputs.get(key)
		inputs.set(key, { ...current, ...describeInput(item), name: current?.name || item.name, ...extra })
	}
	for (const arg of command.arguments || []) withDetails(arg, { positional: true, position: arg.position })
	for (const option of command.options || []) withDetails(option)
	const input = (raw) => (raw ? inputs.get(norm(raw)) : undefined)
	const place = (raw, where, detail) => {
		const found = input(raw)
		if (!found) return false
		Object.assign(found, { in: where }, detail)
		return true
	}

	const schema = schemas[name]
	entry.params = schema.pathParams.map(({ name: param, flag }) => {
		if (flag === 'zone') return { param, from: 'zone' }
		if (!flag) {
			const from = {
				account_id: 'account',
				account_or_zone: 'accountOrZone',
				account_or_zone_id: 'accountOrZoneId'
			}[param]
			if (!from) throw new Error(`Unknown implicit path parameter {${param}} for cf ${name}`)
			return { param, from }
		}
		if (!place(flag, 'path', { key: param, required: true }))
			throw new Error(`Missing path input ${flag} for cf ${name}`)
		return { param, from: 'arg', flag: input(flag).name }
	})
	for (const { name: key, flag } of schema.queryParams) {
		if (flag && !place(flag, 'query', { key })) warnings.push(`query ${key} reads unknown flag ${flag}`)
	}

	const block = objectAfter(src, 'formatDryRun({')
	if (!block) {
		// The generated schema still supplies the path and query for hand-written commands.
		if (name === 'ai run') {
			place('model-name', 'body', { key: ['model'] })
			entry.modelInput = true
		} else if (name === 'registrar registrations create') {
			place('domain-name', 'body', { key: ['domain_name'] })
			place('prefer', 'header', { key: 'Prefer' })
		}
		warnings.push(file ? 'no dry-run block' : 'hand-written CLI workflow')
		entry.handWritten = true
	} else {
		// Headers set from flags, e.g. headers["Prefer"] = String(argv["prefer"]).
		for (const match of src.matchAll(/headers\["([^"]+)"\]\s*=\s*String\(\s*(argv[^)]+)\)/g)) {
			place(flagIn(match[2]), 'header', { key: match[1] })
		}

		// Body. A few commands pick the kind from a flag, as in
		// `argv.file !== undefined ? "octet-stream" : "json"`; the console offers the default,
		// which is the last one named.
		const kindSource = /bodyKind:\s*([^\n]+)/.exec(block)?.[1] || ''
		const kind = [...kindSource.matchAll(/"([\w-]+)"/g)].pop()?.[1] || 'none'
		entry.bodyKind = kind
		const bodyAt = block.search(/\n\s*body:/)
		const bodySrc = bodyAt === -1 ? '' : block.slice(bodyAt).replace(/^\s*body:\s*/, '')
		if (kind === 'json') {
			const unionAt = src.indexOf('const bodyUnions:')
			if (unionAt !== -1) {
				const open = src.indexOf('[', src.indexOf(' = ', unionAt))
				entry.bodyUnions = JSON5.parse(src.slice(open, matchBracket(src, open) + 1)).map(
					({ path, schema, variants }) => ({
						path,
						schema: schema || { oneOf: variants.map((variant) => variant.schema) }
					})
				)
			}
			const sensitiveAt = block.indexOf('sensitiveBodyPaths:')
			if (sensitiveAt !== -1) {
				const open = block.indexOf('[', sensitiveAt)
				entry.sensitiveBodyPaths = JSON5.parse(block.slice(open, matchBracket(block, open) + 1))
			}
			const maxItems = /parseBody\(argv.body, \[\], (\d+)\)/.exec(bodySrc)
			if (maxItems) entry.maxBodyItems = Number(maxItems[1])

			const compact = bodySrc.indexOf('compactBody(')
			if (compact !== -1) {
				const open = bodySrc.indexOf('(', compact)
				const [inner] = splitTopLevel(bodySrc.slice(open + 1, matchBracket(bodySrc, open)))
				if (inner.startsWith('{')) {
					for (const field of bodyFields(inner.slice(1, -1), warnings)) {
						const placed = place(field.flag, 'body', {
							key: field.key,
							...(field.format && { format: field.format }),
							...(field.nullable && { nullable: true })
						})
						if (!placed) warnings.push(`body field ${field.key.join('.')} reads unknown flag ${field.flag}`)
					}
				} else if (!place(flagIn(inner), 'body', { key: [], format: formatOf(inner) || 'json' })) {
					warnings.push('body is neither an object nor a flag')
				}
			}
		}
		if (src.includes('formData.append(')) {
			entry.form = []
			// cf's multipart preview uses CLI flag names. Its append() calls carry the
			// actual wire names and distinguish uploaded files from plain text.
			const multipartFlag = /argv\["([^"]+)"\] !== undefined \? "multipart"/.exec(kindSource)?.[1]
			if (multipartFlag) entry.multipartFlag = multipartFlag
			for (const match of src.matchAll(/formData\.append\(/g)) {
				const open = match.index + match[0].length - 1
				const [field, expression] = splitTopLevel(src.slice(open + 1, matchBracket(src, open)))
				const key = JSON5.parse(field)
				const file = expression.includes('new Blob(') || expression.includes('readMultipartFile(')
				let flag = flagIn(expression)
				if (expression.includes('new Blob(')) flag = 'file'
				if (expression.includes('filePath') || expression.includes('typeof v')) {
					const assignment = src
						.slice(0, open)
						.match(
							/(?:const filePath of|const v =) argv\["([^"]+)"\][^;]*?;?\s*(?:\) \{\s*)?formData\.append$/
						)
					flag = assignment?.[1]
				}
				if (flag === 'body') continue
				if (file && flag) {
					entry.form.push({ field: flag, key, file: true, ...(input(flag)?.array && { array: true }) })
					inputs.delete(norm(flag))
				} else if (!place(flag, 'form', { key })) warnings.push(`form field ${key} has no flag`)
			}
		}
		if (kind === 'multipart') {
			for (const match of src.matchAll(/setNestedValue\(bodyData, \["([^"]+)"\], argv\["([^"]+)"\]\)/g)) {
				const [, key, flag] = match
				if (input(flag) && !input(flag).in) {
					place(flag, 'form', { key })
					entry.jsonFormFlag = flag
				}
			}
		}
		if (kind === 'octet-stream') {
			const type = /"Content-Type":\s*"([^"]+)"/.exec(src)?.[1]
			if (type) entry.contentType = type
		}
	}

	if (src.includes('fetchRawBytes(')) entry.output = 'raw'

	const rules = flagRules(src)
	if (Object.keys(rules).length) entry.rules = rules

	const force = inputs.get('force')
	if (force && !force.in) entry.confirm = true

	entry.args = []
	entry.flags = []
	for (const item of inputs.values()) {
		const key = norm(item.name)
		if (!item.in) {
			if (!CONTROL_FLAGS.has(key))
				warnings.push(`${item.positional ? 'argument' : 'flag'} ${item.name} isn't used`)
			continue
		}
		const { positional, position: _position, ...rest } = item
		// Cloudflare's spec says some path values keep their slashes (R2 object keys); cf
		// encodes them anyway.
		if (rest.in === 'path' && LITERAL_SLASHES.test(rest.description || '')) rest.slashes = 'literal'
		;(positional ? entry.args : entry.flags).push(rest)
	}
	// Positional arguments in the order the CLI takes them.
	const position = (arg) => inputs.get(norm(arg.name))?.position ?? Infinity
	entry.args.sort((a, b) => position(a) - position(b))
	// Search also indexes CLI-only controls such as --body and --dry-run.
	const mappedNames = new Set([...entry.flags, ...entry.args].map((item) => item.name))
	entry.searchContext = [...command.arguments, ...command.options]
		.filter((item) => !mappedNames.has(item.name))
		.map((item) => `${item.name} ${item.description}`)
		.join(' ')
	if (warnings.length) warningsByCommand[name] = warnings
	return entry
}

const commands = meta.commands.filter((command) => command.apiPath).map(readCommand)

// Local-only commands (dev, deploy, tunnels run…) can't run from a web server; listing them
// lets the console explain that instead of saying the command doesn't exist.
const localCommands = meta.commands
	.filter((command) => !command.apiPath)
	.map((command) => ({
		command: command.command.replace(/^cf /, ''),
		summary: command.summary || command.description?.split('\n')[0] || '',
		description: command.description,
		searchContext: [...command.arguments, ...command.options]
			.map((item) => `${item.name} ${item.description}`)
			.join(' '),
		...searchSettings(command)
	}))
	.sort((a, b) => a.command.localeCompare(b.command))

commands.sort((a, b) => a.command.localeCompare(b.command))

// Keep bookmarks and recent commands working across renames. Redirect the detail page
// only when exactly one current command has the old HTTP method and API path.
const previous = existsSync(OUTPUT) ? JSON.parse(readFileSync(OUTPUT, 'utf8')) : {}
const names = new Set([...commands, ...localCommands].map((item) => item.command))
const byEndpoint = new Map()
for (const item of commands) {
	const key = `${item.method} ${item.path}`
	byEndpoint.set(key, byEndpoint.has(key) ? null : item.command)
}
const redirects = {}
for (const item of previous.commands || []) {
	const replacement = byEndpoint.get(`${item.method} ${item.path}`)
	if (!names.has(item.command) && replacement) redirects[item.command] = replacement
}
for (const [oldName, target] of Object.entries(previous.redirects || {})) {
	const replacement = redirects[target] || (names.has(target) && target)
	if (!names.has(oldName) && replacement) redirects[oldName] = replacement
}

// One command per line keeps diffs readable when cf is updated.
const lines = [
	'{',
	`"version":${JSON.stringify(version)},`,
	`"source":${JSON.stringify(`${REPO}/tree/cf@${version}`)},`,
	`"groups":${JSON.stringify(meta.descriptions || {})},`,
	`"local":${JSON.stringify(localCommands)},`,
	`"redirects":${JSON.stringify(Object.fromEntries(Object.entries(redirects).sort()))},`,
	'"commands":[',
	commands.map((command) => JSON.stringify(command)).join(',\n'),
	']',
	'}'
]
writeFileSync(OUTPUT, `${lines.join('\n')}\n`)

const warned = Object.entries(warningsByCommand)
console.log(`Wrote ${commands.length} commands from cf@${version} to ${OUTPUT}`)
if (warned.length) {
	console.log(`${warned.length} commands have CLI-specific behaviour to review:`)
	for (const [name, warnings] of warned) console.log(`  ${name}: ${warnings.join('; ')}`)
}
