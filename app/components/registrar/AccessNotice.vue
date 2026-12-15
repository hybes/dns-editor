<template>
	<div role="alert" class="border-default flex flex-col items-start gap-3 rounded-lg border p-4 text-sm">
		<div class="flex items-start gap-2.5">
			<UIcon name="i-lucide-key-round" class="text-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
			<div class="min-w-0">
				<p class="text-highlighted font-medium break-words">
					{{ connection ? `${connection.label} (${connection.hint})` : 'This connection' }} needs Registrar
					access
				</p>
				<p class="text-muted mt-1">
					Grant Registrar Domains Read for domains and prices, or Registrar Domains Admin to buy and renew.
				</p>
			</div>
		</div>
		<div class="flex flex-wrap gap-2 sm:ps-6">
			<UButton
				size="sm"
				color="neutral"
				variant="outline"
				label="Manage tokens"
				:to="tokensUrl"
				target="_blank"
				trailing-icon="i-lucide-arrow-up-right"
			/>
			<UButton size="sm" color="neutral" variant="outline" label="Connections" to="/connections" />
			<UButton
				size="sm"
				color="neutral"
				variant="ghost"
				icon="i-lucide-refresh-cw"
				label="Check again"
				@click="emit('retry')"
			/>
		</div>
	</div>
</template>

<script setup>
import { API_TOKENS_URL } from '#shared/utils/cloudflare'

const props = defineProps({ account: { type: String, default: '' }, access: { type: Object, required: true } })
const emit = defineEmits(['retry'])
const { connections } = useAuth()
const connection = computed(() => connections.value.find((item) => item.id === props.access.id))
const tokensUrl = computed(() =>
	props.access.accountOwned && props.account
		? `https://dash.cloudflare.com/${encodeURIComponent(props.account)}/api-tokens`
		: API_TOKENS_URL
)
</script>
