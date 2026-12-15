<template>
	<section class="flex min-h-0 min-w-0 flex-col gap-4" aria-label="DNS assistant">
		<div v-if="!turns.length && !pending" class="space-y-3">
			<h3 class="text-highlighted font-semibold">What would you like to check?</h3>
			<div class="divide-default divide-y">
				<UButton
					v-for="question in starters"
					:key="question"
					:label="question"
					color="neutral"
					variant="ghost"
					trailing-icon="i-lucide-arrow-up-right"
					class="w-full justify-between rounded-none px-0 py-3 text-left whitespace-normal"
					@click="ask(question)"
				/>
			</div>
		</div>
		<div
			v-else
			ref="transcript"
			tabindex="0"
			role="log"
			aria-label="Conversation"
			aria-relevant="additions"
			class="focus-visible:outline-primary min-h-28 space-y-5 overflow-y-auto overscroll-contain px-1 py-1"
		>
			<article v-for="turn in turns" :key="turn.id" class="space-y-3 [overflow-wrap:anywhere]">
				<p class="bg-elevated ms-auto w-fit max-w-[92%] rounded-lg px-3 py-2 whitespace-pre-wrap">
					{{ turn.message }}
				</p>
				<div class="space-y-2 leading-relaxed">
					<p class="text-highlighted whitespace-pre-wrap">{{ turn.answer }}</p>
					<ul v-if="turn.suggestions.length" class="marker:text-primary list-disc space-y-1.5 ps-5">
						<li v-for="(suggestion, i) in turn.suggestions" :key="i">{{ suggestion }}</li>
					</ul>
					<p v-if="turn.question" class="font-medium">{{ turn.question }}</p>
				</div>
				<details class="border-default rounded-md border">
					<summary class="text-muted focus-visible:outline-primary cursor-pointer px-3 py-2 text-xs">
						Checked {{ turn.sources.map((source) => source.label).join(' · ') }} · {{ turn.time }}
					</summary>
					<section
						v-for="source in turn.sources"
						:key="source.label"
						class="border-default space-y-2 border-t p-3 text-xs"
					>
						<h4 class="font-semibold">{{ source.label }}</h4>
						<p v-if="source.partial" class="text-warning">Only part of the zone loaded.</p>
						<div v-for="(item, i) in source.findings" :key="i" class="flex justify-between gap-2">
							<span :class="{ 'text-warning': item.level === 'warning' }">{{ item.title }}</span>
							<code class="text-muted min-w-0 text-right">{{ item.type }} {{ relative(item.name) }}</code>
						</div>
						<div
							v-for="item in source.evidence"
							:key="item.name + item.type"
							class="border-default border-t pt-2"
						>
							<UButton
								variant="link"
								color="neutral"
								size="xs"
								class="px-0 text-left font-mono whitespace-normal"
								trailing-icon="i-lucide-arrow-right"
								:label="item.type + ' ' + relative(item.name)"
								@click="emit('target', item)"
							/>
							<p>{{ item.detail }}</p>
							<p class="text-muted">{{ item.resolvers.join(' · ') }}</p>
							<p v-for="answer in item.addresses" :key="answer.source" class="text-muted">
								{{ answer.source }} · {{ answer.status }}
							</p>
						</div>
						<p v-if="source.omittedChecks || source.omittedFindings" class="text-muted">
							{{ source.omittedChecks }} unchecked publicly · {{ source.omittedFindings }} findings
							omitted
						</p>
					</section>
				</details>
				<UButton
					v-if="turn.canCompare"
					label="Review pasted records"
					variant="outline"
					color="neutral"
					@click="emit('compare', turn.message)"
				/>
			</article>
			<p
				v-if="pending"
				class="bg-elevated ms-auto w-fit max-w-[92%] rounded-lg px-3 py-2 [overflow-wrap:anywhere] whitespace-pre-wrap"
			>
				{{ pending }}
			</p>
		</div>
		<div v-if="pending" role="status" class="text-muted flex items-center gap-2">
			<UIcon name="i-lucide-loader-circle" class="size-4 motion-safe:animate-spin" /> Checking DNS…
		</div>
		<UAlert v-if="problem" :title="problem" color="warning" variant="subtle" role="alert" />
		<form ref="composer" class="bg-default shrink-0 space-y-2 py-1" @submit.prevent="ask(draft)">
			<div
				class="border-accented focus-within:ring-primary flex items-end gap-2 rounded-lg border p-2 focus-within:ring-2"
			>
				<textarea
					v-model="draft"
					aria-label="Message the DNS assistant"
					:placeholder="turns.length ? 'Ask a follow-up…' : 'Ask about this zone…'"
					rows="2"
					class="[field-sizing:content] max-h-36 min-h-11 min-w-0 flex-1 resize-y bg-transparent p-1 text-base focus:outline-none sm:text-sm"
					maxlength="4000"
					:disabled="!!pending"
					@keydown="onKey"
				/>
				<UButton
					type="submit"
					icon="i-lucide-arrow-up"
					class="size-10 justify-center"
					aria-label="Send message"
					:loading="!!pending"
					:disabled="!draft.trim() || !!pending"
				/>
			</div>
			<div class="flex items-center justify-between gap-3">
				<p class="text-muted text-xs">Messages and a DNS summary go to OpenAI.</p>
				<UButton
					v-if="turns.length || problem"
					class="shrink-0"
					variant="link"
					size="xs"
					color="neutral"
					label="New chat"
					:disabled="!!pending"
					@click="reset"
				/>
			</div>
		</form>
	</section>
</template>
<script setup>
const props = defineProps({
	zoneId: { type: String, required: true },
	zoneName: { type: String, required: true },
	active: Boolean
})
const emit = defineEmits(['target', 'compare'])
const { call } = useCfApi()
const starters = [
	'What should I improve first?',
	'Do my email records look right?',
	'Do I still need all these DKIM selectors?',
	'Are any aliases broken?'
]
const turns = ref([])
const draft = ref('')
const pending = ref('')
const problem = ref('')
const composer = ref(null)
const transcript = ref(null)
let conversationId
let revision = 0
const relative = (name) =>
	name === props.zoneName
		? '@'
		: name.endsWith('.' + props.zoneName)
			? name.slice(0, -props.zoneName.length - 1)
			: name
function reset() {
	revision++
	conversationId = undefined
	turns.value = []
	problem.value = ''
	draft.value = ''
	pending.value = ''
}
function reveal() {
	nextTick(() => {
		if (!props.active) return
		if (transcript.value) transcript.value.scrollTop = transcript.value.scrollHeight
	})
}
function onKey(e) {
	if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return
	e.preventDefault()
	ask(draft.value)
}
async function ask(text) {
	const message = text.trim()
	if (!message || pending.value) return
	const id = ++revision
	pending.value = message
	problem.value = ''
	draft.value = ''
	reveal()
	try {
		const { result } = await call('ai_dns_editor/chat', { currZone: props.zoneId, message, conversationId })
		if (id !== revision) return
		conversationId = result.conversationId
		turns.value = [
			...turns.value.slice(-9),
			{
				...result,
				id,
				message,
				time: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
			}
		]
	} catch (error) {
		if (id !== revision) return
		problem.value = describeError(error, 'Couldn’t get an answer. Try again.')
		draft.value = message
	} finally {
		if (id === revision) {
			pending.value = ''
			await nextTick()
			if (props.active) {
				const box = composer.value?.querySelector('textarea')
				if (window.matchMedia('(pointer: fine)').matches) box?.focus({ preventScroll: true })
				reveal()
			}
		}
	}
}
watch(
	() => props.active,
	(active) => {
		if (active && turns.value.length) reveal()
	}
)
onBeforeUnmount(reset)
defineExpose({ ask })
</script>
