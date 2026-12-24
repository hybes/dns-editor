<template>
	<UModal
		v-model:open="open"
		:title="pasteOnly ? 'Paste records' : 'Check DNS'"
		:description="zoneName || 'DNS records'"
		:dismissible="!applying"
		:close="!applying"
		:ui="{
			content: 'sm:max-w-2xl',
			body: mode === 'chat' ? 'min-h-0 min-w-0 flex flex-col' : 'min-w-0',
			footer: 'flex-wrap justify-end gap-2'
		}"
		@after:enter="pasteOnly && inputField?.textareaRef?.focus()"
	>
		<template #body>
			<div
				ref="panel"
				class="min-w-0 gap-4 text-sm"
				:class="mode === 'chat' ? 'flex min-h-0 flex-col' : 'grid grid-cols-1'"
			>
				<div
					v-if="!pasteOnly"
					role="group"
					aria-label="Check type"
					class="bg-elevated flex gap-0.5 rounded-lg p-1"
				>
					<UButton
						v-for="tab in tabs"
						:key="tab.id"
						class="min-h-10 grow justify-center px-0.5 max-sm:text-xs"
						:variant="mode === tab.id ? 'solid' : 'ghost'"
						:color="mode === tab.id ? 'primary' : 'neutral'"
						:aria-pressed="mode === tab.id"
						:disabled="applying"
						:label="tab.label"
						@click="switchMode(tab.id)"
					/>
				</div>

				<DnsAssistant
					v-if="aiAvailable && open && !pasteOnly"
					v-show="mode === 'chat'"
					ref="assistant"
					:active="mode === 'chat'"
					:zone-id="zoneId"
					:zone-name="zoneName"
					@target="target($event, true)"
					@compare="comparePaste"
				/>
				<form v-if="textMode || mode === 'record'" class="grid grid-cols-1 gap-3" @submit.prevent="check()">
					<UFormField
						v-if="textMode"
						:label="pasting ? 'DNS records or instructions' : 'Provider instructions'"
						name="instructions"
					>
						<UTextarea
							ref="inputField"
							v-model="input"
							:rows="pasteOnly && !plan ? 8 : 3"
							autoresize
							:maxrows="pasteOnly && !plan ? 12 : 6"
							:maxlength="20000"
							class="w-full"
							:disabled="applying"
							placeholder='TXT  @  "value"'
							:spellcheck="false"
							@input="onInput"
						/>
					</UFormField>
					<template v-else>
						<div class="flex gap-3">
							<UFormField label="Type" name="type"
								><USelect v-model="record.type" :items="CHECK_TYPES" :disabled="applying" class="w-30"
							/></UFormField>
							<UFormField label="Name" name="name" class="min-w-0 grow"
								><UInput
									v-model="record.name"
									class="w-full"
									required
									:disabled="applying"
									autocapitalize="none"
									:spellcheck="false"
									placeholder="@"
							/></UFormField>
						</div>
						<div class="flex gap-3">
							<UFormField v-if="record.type === 'MX'" label="Priority" name="priority"
								><UInput
									v-model="record.priority"
									type="number"
									:min="0"
									:max="65535"
									:required="!!record.content"
									:disabled="applying"
									class="w-25"
							/></UFormField>
							<UFormField class="min-w-0 grow" label="Expected value" name="content" hint="Optional">
								<UTextarea
									v-model="record.content"
									:rows="1"
									autoresize
									:maxrows="4"
									:maxlength="4096"
									class="w-full"
									:disabled="applying"
									:placeholder="placeholders[record.type]"
									autocapitalize="none"
									:spellcheck="false"
								/>
							</UFormField>
						</div>
					</template>
					<UButton
						class="justify-self-end"
						color="neutral"
						variant="outline"
						icon="i-lucide-search"
						:label="plan ? 'Recheck' : 'Check'"
						type="submit"
						:disabled="!ready || busy"
						:loading="checking"
					/>
				</form>

				<div v-if="outcomes.length" role="status" class="space-y-1">
					<div v-for="row in outcomes" :key="row.key" class="flex flex-wrap items-center gap-2">
						<UBadge :color="row.success ? 'success' : 'error'" variant="subtle">{{
							row.success ? 'Applied' : row.uncertain ? 'Unconfirmed' : 'Not applied'
						}}</UBadge>
						<span class="font-mono text-xs break-all">{{ row.type }} {{ row.name }} {{ row.content }}</span>
						<span v-if="!row.success" class="text-error text-xs">{{ row.message }}</span>
					</div>
				</div>
				<UAlert v-if="notice" color="error" variant="subtle" :title="notice" role="alert" />
				<div v-if="checking" class="space-y-3 py-3" role="status">
					<p>
						{{
							outcomes.length
								? 'Rechecking Cloudflare and public DNS…'
								: 'Checking Cloudflare and public DNS…'
						}}
					</p>
					<UProgress aria-label="Checking DNS" size="xs" />
				</div>
				<template v-if="plan">
					<div
						v-if="!pasteOnly"
						role="status"
						class="text-muted flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
					>
						<span
							>{{ plural(plan.recordCount, 'record') }} {{ plan.partial ? 'loaded' : 'in Cloudflare' }} ·
							{{ new Date(plan.checkedAt).toLocaleTimeString('en-GB') }}</span
						>
						<UBadge v-if="!canEdit" color="neutral" variant="subtle">Read only</UBadge>
						<span v-if="attention" class="text-warning">{{ attention }} to review</span>
						<UButton
							v-if="aiAvailable && !textMode"
							class="sm:ms-auto"
							color="primary"
							variant="subtle"
							size="sm"
							icon="i-lucide-message-circle"
							:disabled="busy"
							:label="mode === 'record' ? 'Ask AI about this record' : 'Ask AI for suggestions'"
							@click="askAboutResults"
						/>
					</div>
					<UAlert
						v-if="plan.warnings.length"
						color="warning"
						variant="subtle"
						:title="plan.warnings.join(' ')"
					/>
					<section v-if="plan.records.length" aria-labelledby="comparison">
						<div class="flex items-center justify-between gap-2">
							<h3 id="comparison" class="text-highlighted font-semibold">
								{{ pasteOnly ? 'Records' : review ? 'Proposed changes' : 'Record comparison' }}
							</h3>
							<UButton
								v-if="review && selectable.length > 1"
								size="xs"
								color="neutral"
								variant="link"
								:disabled="busy"
								:label="selected.length === selectable.length ? 'Clear selection' : 'Select all'"
								@click="selected = selected.length === selectable.length ? [] : selectable"
							/>
						</div>
						<ul class="divide-default divide-y">
							<li v-for="row in plan.records" :key="row.key" class="flex items-start gap-2 py-3">
								<UCheckbox
									v-if="review && selectable.includes(row.key)"
									class="shrink-0 p-1"
									size="lg"
									:aria-label="`Select ${row.type} ${row.displayName} ${row.content}`"
									:model-value="selected.includes(row.key)"
									:disabled="busy"
									@update:model-value="toggle(row.key, $event)"
								/>
								<div class="min-w-0 grow space-y-1">
									<div class="flex flex-wrap items-center gap-2">
										<UBadge :color="actions[row.action].color" variant="subtle">{{
											pasting && row.action === 'create' ? 'New' : actions[row.action].label
										}}</UBadge>
										<span class="font-mono text-xs font-semibold break-all"
											>{{ row.type }} {{ row.displayName }}</span
										>
										<span v-if="row.action === 'create'" class="text-muted text-xs"
											>TTL {{ row.ttl === 1 ? 'Auto' : row.ttl
											}}{{
												row.proxied === undefined
													? ''
													: row.proxied
														? ' · Proxied'
														: ' · DNS only'
											}}</span
										>
										<span v-else-if="row.existingProxied" class="text-muted text-xs">Proxied</span>
									</div>
									<p v-if="row.existingContent" class="text-muted text-xs">
										Current <code class="break-all">{{ row.existingContent }}</code>
									</p>
									<p class="font-mono text-xs break-all whitespace-pre-wrap">
										{{ row.priority === null ? '' : row.priority + ' ' }}{{ row.content }}
									</p>
									<p
										v-if="row.action !== 'exists' && !(pasting && row.action === 'create')"
										class="text-muted text-xs"
									>
										{{ row.reason }}
									</p>
									<UButton
										v-if="row.action === 'conflict' && row.existingRecordId"
										color="neutral"
										size="xs"
										variant="link"
										:to="recordPath(row.existingRecordId)"
										label="View existing record"
									/>
								</div>
							</li>
						</ul>
					</section>
					<DnsCheckResults
						v-if="!pasteOnly"
						:plan="plan"
						:zone-id="zoneId"
						:can-edit="canEdit"
						:disabled="busy"
						@target="target"
					/>
				</template>
			</div>
		</template>
		<template #footer>
			<span v-if="expired" role="status" class="text-warning me-auto text-sm">Review expired. Check again.</span>
			<UButton
				v-if="mode === 'zone' || mode === 'email'"
				color="neutral"
				variant="outline"
				icon="i-lucide-refresh-cw"
				:disabled="busy"
				label="Recheck"
				@click="check()"
			/>
			<UButton color="neutral" variant="ghost" label="Close" :disabled="applying" @click="open = false" />
			<UButton
				v-if="review"
				:label="applyLabel"
				:disabled="!selected.length || busy"
				:loading="applying"
				@click="apply"
			/>
		</template>
	</UModal>
</template>

<script setup>
import { CHECK_TYPES } from '#shared/utils/dnsTypes'
const props = defineProps({
	zoneId: { type: String, required: true },
	zoneName: { type: String, default: '' },
	initial: { type: Object, required: true },
	aiAvailable: Boolean,
	canEdit: Boolean
})
const open = defineModel('open', { type: Boolean, default: false })
// Editors paste to add records. Read-only access can still compare a paste with the zone.
const textTab = computed(() => (props.canEdit ? 'paste' : 'instructions'))
// Opened from Paste records, rather than from the tab inside Check DNS.
const pasteOnly = computed(() => props.initial.mode === 'paste')
const tabs = computed(() => [
	{ id: 'zone', label: 'Zone' },
	{ id: 'email', label: 'Email' },
	{ id: 'record', label: 'Record' },
	{ id: textTab.value, label: 'Paste' },
	...(props.aiAvailable ? [{ id: 'chat', label: 'Ask AI' }] : [])
])
const placeholders = {
	TXT: 'TXT value',
	MX: 'mail.example.com',
	CNAME: 'host.example.com',
	A: '192.0.2.1',
	AAAA: '2001:db8::1'
}
const actions = {
	create: { color: 'primary', label: 'Missing' },
	update: { color: 'warning', label: 'Change target' },
	exists: { color: 'success', label: 'Exact match in Cloudflare' },
	conflict: { color: 'warning', label: 'Conflict' },
	unknown: { color: 'neutral', label: 'Unconfirmed' }
}
const { call } = useCfApi()
const notify = useNotify()
const zoneRecords = useZoneRecords(() => props.zoneId)
const recordPath = (id) => `/zones/${props.zoneId}/records/${id}`
const panel = ref(null)
const assistant = ref(null)
const inputField = ref(null)
function askAboutResults() {
	const text =
		mode.value === 'record'
			? 'Check ' + record.value.type + ' at ' + record.value.name + '. What should I do about this record?'
			: mode.value === 'email'
				? 'Review my email DNS. What should I improve and what should I leave alone?'
				: 'Review this zone. What should I improve first, and why?'
	switchMode('chat')
	nextTick(() => assistant.value?.ask(text))
}
function comparePaste(message) {
	switchMode(textTab.value)
	input.value = message
	check()
}
const mode = ref('zone')
const pasting = computed(() => mode.value === 'paste')
const textMode = computed(() => pasting.value || mode.value === 'instructions')
const input = ref('')
const blank = () => ({ type: 'TXT', name: '@', content: '', priority: '' })
const record = ref(blank())
const notice = ref('')
const outcomes = ref([])
const plan = shallowRef(null)
const selected = ref([])
const checking = ref(false)
const applying = ref(false)
const expired = ref(false)
const busy = computed(() => checking.value || applying.value)
const ready = computed(() =>
	textMode.value ? input.value.trim() : mode.value !== 'record' || record.value.name.trim()
)
const review = computed(() => props.canEdit && !expired.value && selectable.value.length && plan.value?.review)
const selectable = computed(() =>
	(plan.value?.records || []).filter((r) => ['create', 'update'].includes(r.action)).map((r) => r.key)
)
const applyLabel = computed(() => {
	const count = selected.value.length
	const adding = plan.value.records.every((r) => r.action !== 'update' || !selected.value.includes(r.key))
	if (!count) return adding && pasting.value ? 'Add selected' : 'Apply selected'
	return adding && pasting.value ? 'Add ' + plural(count, 'record') : 'Apply ' + plural(count, 'change')
})
const attention = computed(
	() =>
		[...plan.value.findings, ...plan.value.checks].filter((r) => r.level === 'warning' || r.level === 'unknown')
			.length
)
const toggle = (key, enabled) => {
	selected.value = enabled ? [...selected.value, key] : selected.value.filter((k) => k !== key)
}
let revision = 0
let expiry
function clear() {
	revision++
	clearTimeout(expiry)
	expired.value = false
	checking.value = false
	selected.value = []
	plan.value = null
	outcomes.value = []
	notice.value = ''
}
watch([record, input], clear, { deep: true, flush: 'sync' })
onBeforeUnmount(clear)
watch(open, (value) => {
	clear()
	if (!value) return
	input.value = ''
	record.value = blank()
	if (props.initial.record) target(props.initial.record, true)
	else switchMode(props.initial.mode)
})
function switchMode(next) {
	if (mode.value === next && (checking.value || plan.value)) return
	clear()
	mode.value = next
	nextTick(() => panel.value?.scrollIntoView({ block: 'start' }))
	if (next === 'zone' || next === 'email') check()
}
function target(row, run = false) {
	clear()
	mode.value = 'record'
	record.value = {
		type: row.type,
		name:
			row.name === props.zoneName
				? '@'
				: row.name.split('.').slice(1).join('.') === props.zoneName
					? row.name.split('.')[0]
					: row.name,
		content: row.content ?? '',
		priority: row.priority ?? ''
	}
	if (run) check()
	nextTick(() => {
		panel.value?.scrollIntoView({ block: 'start' })
		if (!run) panel.value?.querySelector('textarea')?.focus()
	})
}

// Read a paste straight away. Without a record type in it the text may be an accidental
// paste, so it waits for the button rather than going to the server.
function onInput(event) {
	if (!pasting.value || event.inputType !== 'insertFromPaste') return
	nextTick(() => {
		if (/\b(?:A|AAAA|CNAME|TXT|MX)\b/.test(input.value)) check()
	})
}

async function check(compare) {
	if (!open.value || checking.value || !ready.value) return
	const previous = outcomes.value
	const message = notice.value
	clear()
	if (compare) {
		outcomes.value = previous
		notice.value = message
	}
	checking.value = true
	const id = revision
	const params = compare
		? { mode: 'compare', records: compare }
		: mode.value === 'record'
			? { mode: 'record', ...record.value }
			: textMode.value
				? { mode: mode.value, input: input.value }
				: { mode: mode.value }
	try {
		const response = await call('ai_dns_editor/plan', { currZone: props.zoneId, ...params })
		if (id !== revision) return
		const result = response.result
		// A provider can acknowledge a change before its list endpoint catches up.
		// Never offer that same change twice from the automatic recheck.
		if (compare)
			for (const row of result.records) {
				if (
					outcomes.value.some((o) => o.key === row.key && (o.success || o.uncertain)) &&
					['create', 'update'].includes(row.action)
				) {
					row.action = 'unknown'
					row.reason = 'Waiting for the record list to confirm this change. Recheck before retrying.'
				}
			}
		plan.value = result
		// Pasted additions start selected. Replacing an existing target stays a deliberate choice.
		if (pasting.value && !compare && result.review)
			selected.value = result.records.filter((r) => r.action === 'create').map((r) => r.key)
		if (plan.value.review)
			expiry = setTimeout(
				() => {
					expired.value = true
					selected.value = []
				},
				Math.max(0, plan.value.review.expires - Date.now())
			)
	} catch (error) {
		if (id === revision)
			notice.value = [notice.value, describeError(error, 'Couldn’t check DNS. Try again.')]
				.filter(Boolean)
				.join(' ')
	} finally {
		if (id === revision) checking.value = false
	}
}
async function apply() {
	if (!review.value || busy.value || !selected.value.length) return
	const id = revision
	const rows = plan.value.records
	applying.value = true
	let results
	try {
		const response = await call('ai_dns_editor/apply', {
			currZone: props.zoneId,
			reviewId: review.value.id,
			keys: selected.value
		})
		results = response.result.results
	} catch (error) {
		results = error.response?.result?.results
		if (!results) notice.value = describeError(error, 'Couldn’t confirm the changes. Check again before retrying.')
	} finally {
		applying.value = false
	}
	zoneRecords.refresh()
	if (id !== revision) return
	if (pasteOnly.value && results?.length && results.every((r) => r.success)) {
		notify.success(
			`${results.some((r) => r.action === 'update') ? 'Applied' : 'Added'} ${plural(results.length, 'record')}`
		)
		open.value = false
		return
	}
	panel.value?.scrollIntoView({ block: 'start' })
	outcomes.value = (results || []).map((result) => ({
		...result,
		content: rows.find((row) => row.key === result.key)?.content
	}))
	await check(
		rows.map(({ name, type, content, priority, ttl, proxied }) => ({ name, type, content, priority, ttl, proxied }))
	)
}
</script>
