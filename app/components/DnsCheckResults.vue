<template>
	<section v-for="group in groups" :key="group.title" :aria-label="group.title">
		<h3 v-if="!group.fold" class="text-highlighted mb-1 font-semibold">{{ group.title }}</h3>
		<component :is="group.fold ? 'details' : 'div'" class="divide-default divide-y">
			<summary
				v-if="group.fold"
				class="text-highlighted focus-visible:outline-primary cursor-pointer rounded py-2 font-semibold"
			>
				{{ group.title }} <span class="text-muted ms-1 text-xs font-normal">{{ group.rows.length }}</span>
				<span v-if="group.providers" class="text-muted mt-1 block text-sm font-normal">{{
					group.providers
				}}</span>
				<span v-if="group.rotation" class="text-muted mt-1 block text-sm font-normal">{{
					group.rotation
				}}</span>
			</summary>
			<details
				v-for="(item, index) in group.rows"
				:key="item.type + item.name + index"
				class="group py-3"
				:open="expanded(item)"
			>
				<summary class="focus-visible:outline-primary cursor-pointer list-none rounded">
					<span class="flex items-center gap-2">
						<UBadge :color="levels[item.level].color" variant="subtle" size="sm">{{
							item.answers && item.level === 'ok' ? 'Match' : levels[item.level].label
						}}</UBadge>
						<span class="flex min-w-0 grow flex-wrap items-baseline gap-x-2">
							<span class="font-medium">{{ item.title || 'Public DNS' }}</span>
							<code class="text-muted text-xs break-all">{{ item.type }} {{ label(item.name) }}</code>
						</span>
						<UIcon
							name="i-lucide-chevron-down"
							class="text-muted size-4 shrink-0 group-open:rotate-180"
							aria-hidden="true"
						/>
					</span>
					<span
						v-if="
							needsReview(item) ||
							(!item.answers && !item.values.length) ||
							!plan.tools.length ||
							item.addresses
						"
						class="text-muted mt-1 block"
						>{{ item.detail }}</span
					>
					<span v-else class="text-muted mt-1 hidden group-open:block">{{ item.detail }}</span>
				</summary>
				<template v-if="item.answers">
					<dl class="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-xs">
						<template v-for="answer in evidence(item)" :key="answer.source">
							<dt class="text-muted">{{ answer.source }}</dt>
							<dd class="min-w-0">
								<span v-if="answer.selectorKey" class="text-muted block">{{ answer.selectorKey }}</span>
								<span v-if="!answer.values.length || answer.unknown">{{ answer.status }}</span>
								<code
									v-for="value in answer.values"
									:key="value"
									class="block break-all whitespace-pre-wrap"
									>{{ value }}</code
								>
								<span v-if="answer.count > answer.values.length" class="text-muted"
									>+{{ answer.count - answer.values.length }} more</span
								>
							</dd>
						</template>
						<template v-for="entry in item.addresses?.answers" :key="entry.source + ' addresses'">
							<dt class="text-muted">{{ entry.source }}</dt>
							<dd>{{ entry.status }}</dd>
						</template>
					</dl>
				</template>
				<template v-else>
					<code
						v-for="(value, i) in item.values"
						:key="i"
						class="mt-1 block text-xs break-all whitespace-pre-wrap"
						>{{ value }}</code
					>
				</template>
				<div class="mt-2 flex flex-wrap gap-2">
					<UButton
						v-if="item.recordId"
						:disabled="disabled"
						:to="`/zones/${zoneId}/records/${item.recordId}`"
						color="neutral"
						variant="outline"
						size="sm"
						:label="canEdit && needsReview(item) ? 'Review record' : 'View record'"
					/>
					<UButton
						v-if="!item.answers && !item.name.includes('*')"
						:disabled="disabled"
						:label="!item.values.length && canEdit && !plan.partial ? 'Compare a value' : 'Check record'"
						color="neutral"
						variant="outline"
						size="sm"
						@click="emit('target', item, !!item.values.length || !canEdit || plan.partial)"
					/>
					<UButton
						v-if="item.answers && canEdit && !plan.partial && !item.count && !plan.records.length"
						size="sm"
						variant="outline"
						color="neutral"
						:disabled="disabled"
						label="Compare a value"
						@click="emit('target', item, false)"
					/>
					<UButton
						v-if="item.answers"
						:to="{ path: '/tools/propagation', query: { name: item.name, type: item.type, zone: zoneId } }"
						size="sm"
						color="neutral"
						variant="link"
						:disabled="disabled"
						label="Check propagation"
						trailing-icon="i-lucide-arrow-right"
					/>
				</div>
			</details>
		</component>
	</section>
	<p v-if="plan.omittedFindings || plan.omittedChecks" class="text-muted text-xs">
		<span v-if="plan.omittedFindings">{{ plan.omittedFindings }} more findings. </span>
		<span v-if="plan.omittedChecks"
			>{{ plural(plan.omittedChecks, 'record set') }}
			{{ plan.omittedChecks === 1 ? 'wasn’t' : 'weren’t' }} checked publicly.
		</span>
		Use Check record for a specific name.
	</p>
</template>
<script setup>
const props = defineProps({
	plan: { type: Object, required: true },
	zoneId: { type: String, required: true },
	canEdit: Boolean,
	disabled: Boolean
})
const emit = defineEmits(['target'])
const levels = {
	ok: { label: 'Found', color: 'success' },
	info: { label: 'Info', color: 'neutral' },
	warning: { label: 'Review', color: 'warning' },
	unknown: { label: 'Unconfirmed', color: 'neutral' }
}
const label = (name) =>
	name === props.plan.zoneName
		? '@'
		: name.endsWith('.' + props.plan.zoneName)
			? name.slice(0, -props.plan.zoneName.length - 1)
			: name
const evidence = (item) => [
	{ source: 'Zone', values: item.configured, count: item.count, status: props.plan.partial ? 'Incomplete' : 'None' },
	...item.answers
]
const needsReview = (item) => item.level === 'unknown' || item.level === 'warning'
const expanded = (item) =>
	!props.plan.tools.length && !props.plan.records.length && props.plan.checks.length === 1 && !!item.answers
const groups = computed(() => {
	const { tools, findings, checks } = props.plan
	const grouped = tools.includes('zone') || tools.includes('email')
	const selectors = findings.filter(
		(item) => grouped && item.values.length && !needsReview(item) && item.name.includes('._domainkey.')
	)
	const providers = new Map()
	for (const row of selectors) {
		const provider = row.title === 'DKIM selector' ? 'Other' : row.title.replace(' · DKIM', '')
		providers.set(provider, (providers.get(provider) || 0) + 1)
	}
	const checkedKeys = checks.filter(
		(row) => row.type === 'CNAME' && row.answers.every((a) => a.selectorKey) && !needsReview(row)
	)
	const emptySes = checkedKeys.filter(
		(row) =>
			row.answers.every((a) => a.selectorKey === 'Empty key') &&
			selectors.some((s) => s.name === row.name && s.title === 'Amazon SES · DKIM')
	).length
	const warnings = [...findings, ...checks]
		.filter(needsReview)
		.sort((a, b) => Number(a.level === 'unknown') - Number(b.level === 'unknown'))
	return [
		{ title: 'Needs review', rows: warnings },
		{
			title: tools.includes('email') ? 'Email DNS' : 'Zone findings',
			rows: findings.filter((item) => !needsReview(item) && !selectors.includes(item))
		},
		{
			title: 'DKIM selectors',
			rows: selectors,
			fold: true,
			rotation: emptySes
				? plural(emptySes, 'SES selector') +
					(emptySes === 1 ? ' has' : ' have') +
					' an empty key. This can be normal during rotation.'
				: '',
			providers: [...providers].map(([name, count]) => name + ' (' + count + ')').join(' · ')
		},
		{ title: 'Resolver answers', rows: checks.filter((item) => !needsReview(item)), fold: grouped }
	].filter((group) => group.rows.length)
})
</script>
