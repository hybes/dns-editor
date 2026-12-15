<template>
	<form class="flex flex-col gap-4" @submit.prevent="generate(false)">
		<UFormField label="What are you naming?" name="brief" :error="error || undefined">
			<UTextarea
				v-model="brief"
				placeholder="A typing tutor for writers. Short, playful names with a rhythm to them."
				:rows="2"
				maxlength="500"
				:disabled="busy"
				autoresize
				class="w-full"
				@update:model-value="error = ''"
			/>
		</UFormField>
		<div class="flex flex-wrap items-end gap-3">
			<UFormField label="Style" class="min-w-34 flex-1 sm:max-w-52">
				<USelect v-model="style" :items="styles" :disabled="busy" class="w-full" />
			</UFormField>
			<UFormField label="Max length" class="min-w-32 flex-1 sm:max-w-44">
				<USelect v-model="maxLength" :items="lengths" :disabled="busy" class="w-full" />
			</UFormField>
			<UButton
				type="submit"
				icon="i-lucide-sparkles"
				label="Generate ideas"
				:loading="busy"
				class="justify-center max-sm:w-full"
			/>
		</div>
		<p role="status" class="sr-only">{{ busy ? 'Generating names…' : error || announcement }}</p>
		<fieldset v-if="ideas.length" :disabled="busy" class="border-default flex min-w-0 flex-col gap-3 border-t pt-3">
			<legend class="sr-only">Suggested names</legend>
			<div class="flex flex-wrap items-center justify-between gap-2 text-sm">
				<p class="text-muted">{{ selected.length }} of {{ limit }} names selected</p>
				<UButton
					type="button"
					label="Clear selection"
					color="neutral"
					variant="link"
					size="sm"
					class="p-0"
					:disabled="!selected.length"
					@click="selected = []"
				/>
			</div>
			<div class="flex flex-wrap gap-2">
				<UButton
					v-for="name in ideas"
					:key="name"
					type="button"
					:label="name"
					:icon="selected.includes(name) ? 'i-lucide-check' : 'i-lucide-plus'"
					:aria-pressed="selected.includes(name)"
					:color="selected.includes(name) ? 'primary' : 'neutral'"
					:variant="selected.includes(name) ? 'soft' : 'outline'"
					:disabled="!selected.includes(name) && selected.length >= limit"
					class="font-mono"
					@click="toggle(name)"
				/>
			</div>
			<div class="flex flex-wrap items-center gap-2">
				<UButton
					type="button"
					icon="i-lucide-search"
					:label="checkLabel"
					:disabled="!selected.length || !endings || selected.length > limit || busy || searching"
					@click="emit('check', [...selected])"
				/>
				<UButton
					type="button"
					:label="selected.length ? 'More like these' : 'More ideas'"
					color="neutral"
					variant="outline"
					:disabled="busy"
					@click="generate(true)"
				/>
			</div>
			<p v-if="!endings" class="text-warning text-sm">Choose at least one ending below.</p>
			<p v-else-if="selected.length > limit" class="text-warning text-sm">
				Select up to {{ limit }} names for these endings.
			</p>
		</fieldset>
	</form>
</template>

<script setup>
const props = defineProps({
	endings: { type: Number, required: true },
	maxCandidates: { type: Number, required: true },
	searching: Boolean
})
const emit = defineEmits(['check'])
const { call } = useCfApi()
const styles = [
	{ value: 'mixed', label: 'Mixed' },
	{ value: 'descriptive', label: 'Descriptive' },
	{ value: 'compound', label: 'Compound words' },
	{ value: 'invented', label: 'Invented' }
]
const lengths = [8, 12, 20].map((value) => ({ label: `${value} letters`, value }))
const brief = ref('')
const style = ref('mixed')
const maxLength = ref(12)
const ideas = ref([])
const selected = ref([])
const error = ref('')
const busy = ref(false)
const announcement = ref('')
const limit = computed(() => Math.min(12, Math.floor(props.maxCandidates / Math.max(props.endings, 1))))
const checkLabel = computed(() => {
	const count = selected.value.length * props.endings
	return count ? `Check ${plural(count, 'domain')}` : 'Check availability'
})
const toggle = (name) => {
	selected.value = selected.value.includes(name)
		? selected.value.filter((item) => item !== name)
		: [...selected.value, name]
}

let previous = []
const generate = async (more) => {
	if (busy.value) return
	if (!brief.value.trim()) {
		error.value = 'Describe the project first.'
		return
	}
	error.value = ''
	announcement.value = ''
	busy.value = true
	try {
		const favourites = more ? selected.value : []
		const exclude = more ? previous : []
		const { result } = await call('domain_ideas', {
			brief: brief.value.trim(),
			style: style.value,
			maxLength: maxLength.value,
			favourites,
			exclude
		})
		previous = [...exclude, ...result.names].slice(-48)
		ideas.value = [...favourites, ...result.names]
		selected.value = favourites.length ? favourites : result.names.slice(0, Math.min(3, limit.value))
		announcement.value = `${plural(result.names.length, 'new idea')}. ${selected.value.length} selected.`
	} catch (reason) {
		error.value = describeError(reason, 'Couldn’t generate names. Try again.')
	} finally {
		busy.value = false
	}
}
</script>
