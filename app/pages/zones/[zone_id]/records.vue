<template>
	<UDashboardPanel id="zone-records" class="@container/records" :ui="{ body: 'pt-3 sm:pt-4' }">
		<template #header>
			<UDashboardNavbar
				:ui="{
					root: 'h-auto min-h-(--ui-header-height) @max-[19rem]/records:flex-wrap @max-[19rem]/records:py-2',
					left: '@max-[19rem]/records:w-full'
				}"
			>
				<template #leading>
					<UDashboardSidebarCollapse />
				</template>

				<template #title>
					<span v-if="zoneName" class="truncate" :title="zoneName">{{ zoneName }}</span>
					<span v-else-if="zoneLoading" class="bg-elevated block h-5 w-40 animate-pulse rounded-md">
						<span class="sr-only">Loading zone</span>
					</span>
					<span v-else>DNS records</span>
					<span v-if="zoneName" class="text-muted hidden shrink-0 gap-2 text-sm font-normal xl:flex">
						<span aria-hidden="true" class="text-dimmed">/</span> DNS records
					</span>
				</template>

				<template #right>
					<UFieldGroup v-if="!compact">
						<UButton
							ref="copyButton"
							icon="i-lucide-copy"
							label="Copy zone config"
							color="neutral"
							variant="outline"
							:loading="zoneAction === 'copy'"
							:disabled="Boolean(zoneAction)"
							@click="exportZone('copy')"
						/>
						<UButton
							icon="i-lucide-download"
							label="Export"
							aria-label="Export zone file"
							color="neutral"
							variant="outline"
							:loading="zoneAction === 'download'"
							:disabled="Boolean(zoneAction)"
							@click="exportZone('download')"
						/>
					</UFieldGroup>
					<UButton
						icon="i-lucide-list-checks"
						:label="isMobile ? undefined : 'Check DNS'"
						aria-label="Check DNS"
						title="Check DNS"
						class="max-sm:size-10 max-sm:justify-center"
						color="neutral"
						variant="outline"
						@click="openChecker('zone')"
					/>
					<UButton
						v-if="canEdit && pasteInToolbar"
						icon="i-lucide-clipboard-paste"
						label="Paste records"
						color="neutral"
						variant="outline"
						@click="openChecker('paste')"
					/>
					<UButton
						v-if="canEdit"
						icon="i-lucide-plus"
						:label="isMobile ? 'Add' : 'Add record'"
						aria-label="Add record"
						:to="createLink"
						class="max-sm:min-h-10"
					/>
					<UTooltip v-if="!compact" text="Refresh records">
						<UButton
							icon="i-lucide-refresh-cw"
							color="neutral"
							variant="ghost"
							aria-label="Refresh records"
							:loading="loading"
							@click="refreshRecords"
						/>
					</UTooltip>
					<UDropdownMenu :items="moreItems" :content="{ align: 'end' }">
						<UButton
							ref="moreButton"
							icon="i-lucide-ellipsis"
							color="neutral"
							variant="ghost"
							aria-label="More record actions"
							class="max-sm:size-10 max-sm:justify-center"
						/>
					</UDropdownMenu>
				</template>
			</UDashboardNavbar>

			<UDashboardToolbar
				ref="toolbar"
				:ui="{
					root: 'flex-wrap gap-x-3 gap-y-2 py-3 overflow-visible',
					left: 'min-w-0 grow basis-72 gap-2 sm:max-w-lg @max-[19rem]/records:flex-col',
					right: 'flex-wrap gap-x-3 gap-y-1'
				}"
			>
				<template #left>
					<UFormField
						label="Search records"
						name="record-search"
						class="min-w-0 flex-1 @max-[19rem]/records:w-full"
						:ui="{ labelWrapper: 'sr-only', container: 'mt-0' }"
					>
						<UInput
							ref="searchField"
							v-model="searchInput"
							type="search"
							icon="i-lucide-search"
							:placeholder="isMobile ? 'Search' : 'Search records'"
							autocomplete="off"
							autocapitalize="off"
							:ui="{ base: 'max-sm:min-h-10 max-sm:pe-2' }"
							:spellcheck="false"
							class="w-full"
							@update:model-value="commitSearch"
						>
							<template v-if="!isMobile && !searchInput" #trailing>
								<UKbd value="/" />
							</template>
						</UInput>
					</UFormField>
					<UFormField
						label="Record types"
						name="record-types"
						class="w-32 shrink-0 sm:w-40 @max-[19rem]/records:w-full!"
						:ui="{ labelWrapper: 'sr-only', container: 'mt-0' }"
					>
						<USelectMenu
							:model-value="selectedTypes"
							:items="typeItems"
							value-key="value"
							multiple
							placeholder="All types"
							:search-input="false"
							class="w-full max-sm:min-h-10"
							:ui="{ content: 'min-w-40' }"
							@update:model-value="setTypes"
						>
							<template v-if="selectedTypes.length > 1" #default>
								<span class="truncate" :title="selectedTypes.join(', ')">{{
									plural(selectedTypes.length, 'type')
								}}</span>
							</template>
						</USelectMenu>
					</UFormField>
				</template>

				<template #right>
					<template v-if="selectedRows.length">
						<p class="text-highlighted text-sm tabular-nums" role="status">{{ selectionLabel }}</p>
						<UButton
							v-if="canSelectAllMatching"
							color="neutral"
							variant="link"
							:label="selectAllLabel"
							@click="selectAllMatching"
						/>
						<UButton
							ref="clearSelectionButton"
							color="neutral"
							variant="ghost"
							label="Clear"
							aria-label="Clear selection"
							@click="clearSelectionFromToolbar"
						/>
						<UButton
							color="error"
							variant="soft"
							icon="i-lucide-trash-2"
							:label="`Delete ${formatNumber(selectedRows.length)}`"
							:disabled="partial"
							@click="openDelete(selectedRows)"
						/>
					</template>
					<template v-else>
						<p v-if="loaded" class="text-muted text-sm tabular-nums" aria-live="polite">
							{{ countLabel }}
						</p>
						<UDropdownMenu v-if="!compact" :items="columnItems" :content="{ align: 'end' }">
							<UButton icon="i-lucide-columns-3" label="Columns" color="neutral" variant="outline" />
						</UDropdownMenu>
					</template>
				</template>
			</UDashboardToolbar>
		</template>

		<template #body>
			<ZoneAccessNote :access="zoneAccess" area="records" subject="records" />
			<UAlert
				v-if="recordsError"
				color="error"
				variant="subtle"
				icon="i-lucide-circle-alert"
				:title="loaded ? 'Couldn’t refresh DNS records' : 'Couldn’t load DNS records'"
				:description="loaded ? `${sentence(recordsError)} The list below may be out of date.` : recordsError"
				:actions="[
					{
						label: 'Try again',
						icon: 'i-lucide-refresh-cw',
						color: 'neutral',
						variant: 'outline',
						loading,
						onClick: refreshRecords
					}
				]"
			/>

			<UAlert
				v-if="partial"
				color="warning"
				variant="subtle"
				icon="i-lucide-triangle-alert"
				title="Some records didn’t load"
				:description="`${sentence(partialMessage)} Bulk delete is off until the full list loads.`"
				:actions="[
					{
						label: 'Try again',
						icon: 'i-lucide-refresh-cw',
						color: 'neutral',
						variant: 'outline',
						loading,
						onClick: refreshRecords
					}
				]"
			/>

			<UAlert
				v-if="quotaWarning"
				color="warning"
				variant="subtle"
				icon="i-lucide-triangle-alert"
				:title="quotaWarning.title"
				:description="quotaWarning.description"
			/>

			<UAlert
				v-if="zoneError && !zoneName"
				color="neutral"
				variant="subtle"
				icon="i-lucide-info"
				title="Couldn’t load zone details"
				:description="`${sentence(zoneError)} Names are shown in full until it loads.`"
				:actions="[
					{
						label: 'Try again',
						icon: 'i-lucide-refresh-cw',
						color: 'neutral',
						variant: 'outline',
						loading: zoneLoading,
						onClick: () => zoneApi.refresh()
					}
				]"
			/>

			<div v-if="loaded || !recordsError" class="flex min-h-[min(12rem,32dvh)] flex-1 flex-col gap-3">
				<UTable
					v-model:row-selection="rowSelection"
					:data="pageRows"
					:columns="columns"
					:column-visibility="columnVisibility"
					:get-row-id="getRowId"
					:loading="loading || !loaded"
					:meta="TABLE_META"
					sticky="header"
					caption="DNS records"
					class="ring-default min-h-0 rounded-xl ring"
					:ui="{
						thead: 'bg-muted',
						th: 'px-3 py-2 first:ps-4 last:pe-3 @max-[19rem]/records:px-1!',
						td: 'px-3 py-2.5 first:ps-4 last:pe-2 @max-[19rem]/records:px-1!',
						tr: 'data-[selected=true]:bg-primary/8'
					}"
				>
					<template v-for="column in SORTABLE_COLUMNS" :key="column.id" #[column.slot]>
						<UButton
							color="neutral"
							variant="ghost"
							size="sm"
							class="-mx-2.5 text-sm"
							:class="sort.id === column.id ? 'text-highlighted' : 'text-toned'"
							:label="column.label"
							:trailing-icon="sortIcon(column.id)"
							:aria-label="sortAriaLabel(column)"
							@click="toggleSort(column.id)"
						/>
					</template>

					<template #select-header="{ table }">
						<UCheckbox
							:model-value="
								table.getIsSomePageRowsSelected() ? 'indeterminate' : table.getIsAllPageRowsSelected()
							"
							:disabled="!pageRows.length"
							aria-label="Select all records on this page"
							@update:model-value="(value) => table.toggleAllPageRowsSelected(!!value)"
						/>
					</template>

					<template #select-cell="{ row }">
						<UCheckbox
							:model-value="row.getIsSelected()"
							:aria-label="`Select ${row.original.label}`"
							@update:model-value="(value) => row.toggleSelected(!!value)"
						/>
					</template>

					<template #summary-cell="{ row }">
						<div class="flex min-w-0 flex-col gap-1">
							<div class="flex min-w-0 items-center gap-2 @max-[19rem]/records:flex-wrap">
								<NuxtLink
									:to="editLink(row.original.id)"
									:title="row.original.record.name"
									class="text-highlighted focus-visible:outline-primary min-w-0 truncate rounded-sm font-medium hover:underline focus-visible:outline-2 focus-visible:outline-offset-2"
								>
									<span class="sr-only"
										>{{ canEdit ? 'Edit' : 'View' }} {{ row.original.type }} record
									</span>
									{{ row.original.displayName }}
								</NuxtLink>
								<UBadge
									:color="getRecordTypeColor(row.original.type)"
									variant="subtle"
									size="sm"
									class="shrink-0 font-mono"
								>
									{{ row.original.type }}
								</UBadge>
								<UBadge
									v-if="row.original.record.proxiable && proxiedState(row.original.record)"
									color="primary"
									variant="outline"
									size="sm"
									class="shrink-0"
								>
									Proxied
								</UBadge>
							</div>
							<p class="text-muted line-clamp-2 font-mono text-[0.8125rem] break-all">
								<span v-if="row.original.priority !== null" class="text-dimmed"
									>{{ row.original.priority }}&nbsp;</span
								>{{ row.original.value }}
							</p>
						</div>
					</template>

					<template #type-cell="{ row }">
						<UBadge :color="getRecordTypeColor(row.original.type)" variant="subtle" class="font-mono">
							{{ row.original.type }}
						</UBadge>
					</template>

					<template #name-cell="{ row }">
						<div class="flex min-w-0 flex-col">
							<NuxtLink
								:to="editLink(row.original.id)"
								:title="row.original.record.name"
								class="text-highlighted focus-visible:outline-primary truncate rounded-sm font-medium hover:underline focus-visible:outline-2 focus-visible:outline-offset-2"
							>
								<span class="sr-only"
									>{{ canEdit ? 'Edit' : 'View' }} {{ row.original.type }} record
								</span>
								{{ row.original.displayName }}
							</NuxtLink>
							<span
								v-if="row.original.record.comment"
								class="text-dimmed truncate text-xs"
								:title="row.original.record.comment"
							>
								{{ row.original.record.comment }}
							</span>
						</div>
					</template>

					<template #value-cell="{ row }">
						<div class="flex min-w-0 items-center gap-1.5">
							<span
								v-if="row.original.priority !== null"
								class="text-dimmed shrink-0 font-mono tabular-nums"
							>
								<span class="sr-only">Priority </span>{{ row.original.priority }}
							</span>
							<span
								class="text-default min-w-0 truncate font-mono text-[0.8125rem]"
								:title="row.original.value"
							>
								{{ row.original.value }}
							</span>
							<UButton
								v-if="row.original.value"
								icon="i-lucide-copy"
								color="neutral"
								variant="ghost"
								size="xs"
								class="text-dimmed ms-auto shrink-0 opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
								:aria-label="`Copy value of ${row.original.label}`"
								@click="copyValue(row.original)"
							/>
						</div>
					</template>

					<template #ttl-cell="{ row }">
						<span class="tabular-nums">{{ formatTtl(row.original.record.ttl) }}</span>
					</template>

					<template #proxied-cell="{ row }">
						<USwitch
							v-if="row.original.record.proxiable"
							:model-value="proxiedState(row.original.record)"
							:loading="row.original.id in pendingProxy"
							:disabled="row.original.id in pendingProxy || !canEdit"
							:aria-label="`Proxy ${row.original.label} through Cloudflare`"
							@update:model-value="(value) => setProxied(row.original, value)"
						/>
						<span v-else class="text-dimmed">
							<span aria-hidden="true">–</span>
							<span class="sr-only">Can’t be proxied</span>
						</span>
					</template>

					<template #modified-cell="{ row }">
						<time
							v-if="row.original.modified"
							:datetime="row.original.record.modified_on"
							:title="formatDate(row.original.modified, 'datetime')"
							class="tabular-nums"
						>
							{{ formatRelative(row.original.modified) }}
						</time>
					</template>

					<template #actions-header>
						<span class="sr-only">Actions</span>
					</template>

					<template #actions-cell="{ row }">
						<div class="flex justify-end">
							<UDropdownMenu :items="rowActions(row.original)" :content="{ align: 'end' }">
								<UButton
									icon="i-lucide-ellipsis-vertical"
									color="neutral"
									variant="ghost"
									:aria-label="`Actions for ${row.original.label}`"
									class="justify-center max-sm:size-10 @max-[19rem]/records:w-6!"
								/>
							</UDropdownMenu>
						</div>
					</template>

					<template #loading>
						<div v-if="!loaded" role="status" class="flex flex-col gap-3 text-start">
							<span class="sr-only">Loading DNS records</span>
							<div v-for="line in 6" :key="line" class="flex items-center gap-4">
								<USkeleton class="h-5 w-12" />
								<USkeleton class="h-4 w-32" />
								<USkeleton class="h-4 flex-1" />
							</div>
						</div>
						<UEmpty v-else v-bind="emptyState" variant="naked" />
					</template>

					<template #empty>
						<UEmpty v-bind="emptyState" variant="naked" />
					</template>
				</UTable>

				<div
					v-if="loaded && sortedRows.length > PAGE_SIZES[0]"
					class="flex flex-wrap items-center justify-between gap-3"
				>
					<p class="text-muted text-sm tabular-nums">{{ rangeLabel }}</p>
					<div class="flex flex-wrap items-center gap-3">
						<UFormField
							label="Rows per page"
							name="records-page-size"
							orientation="horizontal"
							:ui="{ root: 'items-center gap-2', label: 'text-muted font-normal' }"
						>
							<USelect
								:model-value="pageSize"
								:items="PAGE_SIZE_ITEMS"
								class="w-20"
								@update:model-value="setPageSize"
							/>
						</UFormField>
						<UPagination
							v-if="pageCount > 1"
							:page="page"
							:total="sortedRows.length"
							:items-per-page="pageSize"
							:sibling-count="isMobile ? 0 : 1"
							show-edges
							@update:page="setPage"
						/>
					</div>
				</div>
			</div>

			<UModal
				v-model:open="deleteOpen"
				:title="deleteTitle"
				:description="deleteDescription"
				:dismissible="!deleting"
				:close="!deleting"
			>
				<template #body>
					<div class="flex flex-col gap-3">
						<UAlert
							v-if="deleteSummary"
							role="alert"
							color="error"
							variant="subtle"
							icon="i-lucide-circle-alert"
							:title="deleteSummary.title"
							:description="deleteSummary.description"
						/>
						<ul class="divide-default max-h-80 divide-y overflow-y-auto">
							<li
								v-for="target in deleteTargets"
								:key="target.id"
								class="flex min-w-0 flex-col gap-0.5 py-2"
							>
								<div class="flex min-w-0 items-center gap-2">
									<UBadge
										:color="getRecordTypeColor(target.type)"
										variant="subtle"
										size="sm"
										class="shrink-0 font-mono"
									>
										{{ target.type }}
									</UBadge>
									<span
										class="text-highlighted min-w-0 truncate text-sm font-medium"
										:title="target.record.name"
									>
										{{ target.displayName }}
									</span>
								</div>
								<p class="text-muted truncate font-mono text-xs" :title="target.value">
									{{ target.value }}
								</p>
								<p v-if="deleteFailures[target.id]" class="text-error text-xs">
									{{ deleteFailures[target.id] }}
								</p>
							</li>
						</ul>
					</div>
				</template>
				<template #footer>
					<div class="flex w-full justify-end gap-2">
						<UButton
							color="neutral"
							variant="ghost"
							:label="deleteSummary ? 'Close' : 'Cancel'"
							:disabled="deleting"
							@click="deleteOpen = false"
						/>
						<UButton
							color="error"
							icon="i-lucide-trash-2"
							:label="deleteButtonLabel"
							:loading="deleting"
							@click="confirmDelete"
						/>
					</div>
				</template>
			</UModal>

			<UModal
				v-model:open="manualCopyOpen"
				title="Copy zone config"
				description="Clipboard access was blocked."
				:ui="{ content: 'sm:max-w-2xl' }"
				@after:enter="selectConfig"
				@after:leave="finishManualCopy"
			>
				<template #body>
					<UTextarea
						ref="configField"
						:model-value="manualConfig"
						:aria-label="zoneName ? `Zone file for ${zoneName}` : 'Zone file'"
						readonly
						:spellcheck="false"
						:rows="12"
						class="w-full"
						:ui="{ base: 'font-mono text-sm' }"
					/>
				</template>
				<template #footer>
					<div class="flex w-full justify-end gap-2">
						<UButton color="neutral" variant="outline" label="Select all" @click="selectConfig" />
						<UButton label="Done" @click="manualCopyOpen = false" />
					</div>
				</template>
			</UModal>

			<UModal
				v-model:open="importOpen"
				title="Import zone file"
				:description="`Records will be added to ${zoneName || 'this zone'}.`"
				:dismissible="!importing"
				:close="!importing"
				:ui="{ content: 'sm:max-w-xl' }"
			>
				<template #body>
					<div class="flex flex-col gap-4">
						<UFormField
							label="BIND zone file"
							name="zone-file-upload"
							:ui="{ labelWrapper: 'sr-only', container: 'mt-0' }"
						>
							<UFileUpload
								v-model="importFile"
								accept=".zone,.txt,.db,.bind,text/plain"
								label="Choose a BIND zone file"
								:disabled="importing"
								layout="list"
								icon="i-lucide-file-up"
								class="w-full"
							/>
						</UFormField>
						<UFormField label="Zone file contents" name="zone-file-contents">
							<UTextarea
								v-model="importText"
								:disabled="importing || readingFile"
								:spellcheck="false"
								autocapitalize="off"
								autocomplete="off"
								:rows="8"
								placeholder="www 3600 IN A 192.0.2.1"
								class="w-full"
								:ui="{ base: 'font-mono text-sm' }"
							/>
						</UFormField>
						<UCheckbox
							v-model="importProxied"
							name="zone-file-proxied"
							label="Proxy eligible A, AAAA and CNAME records"
							:disabled="importing"
						/>
						<UAlert
							v-if="importNotice"
							role="alert"
							:color="importNotice.color"
							variant="subtle"
							:icon="importNotice.color === 'error' ? 'i-lucide-circle-alert' : 'i-lucide-triangle-alert'"
							:title="importNotice.title"
							:description="importNotice.description"
						/>
					</div>
				</template>
				<template #footer>
					<div class="flex w-full justify-end gap-2">
						<UButton
							color="neutral"
							variant="ghost"
							label="Cancel"
							:disabled="importing"
							@click="importOpen = false"
						/>
						<UButton
							icon="i-lucide-upload"
							label="Import records"
							:loading="importing"
							:disabled="readingFile || !importText.trim()"
							@click="importZone"
						/>
					</div>
				</template>
			</UModal>

			<AiDnsEditorModal
				:key="zoneId"
				v-model:open="aiOpen"
				:initial="aiInitial"
				:ai-available="aiAvailable"
				:can-edit="canEdit"
				:zone-id="zoneId"
				:zone-name="zoneName"
			/>

			<RecordScanSlideover v-model:open="scanOpen" :zone-id="zoneId" :zone-name="zoneName" />

			<!-- The record create/edit panel opens over the table, which stays mounted. -->
			<NuxtPage @paste-records="openChecker('paste')" />
		</template>
	</UDashboardPanel>
</template>

<script setup>
import {
	breakpointsTailwind,
	useBreakpoints,
	useDebounceFn,
	useElementSize,
	useLocalStorage,
	useNow
} from '@vueuse/core'
import { CHECK_TYPES, PROPAGATION_TYPES } from '#shared/utils/dnsTypes'

const SORTABLE_COLUMNS = [
	{ id: 'type', label: 'Type', slot: 'type-header' },
	{ id: 'name', label: 'Name', slot: 'name-header' },
	{ id: 'modified', label: 'Modified', slot: 'modified-header' }
]
const DEFAULT_SORT = { id: 'type', desc: false }
const PAGE_SIZES = [25, 50, 100, 250]
const DEFAULT_PAGE_SIZE = 50
const PAGE_SIZE_ITEMS = PAGE_SIZES.map((size) => ({ label: String(size), value: size }))
const HIDEABLE_COLUMNS = [
	{ id: 'type', label: 'Type' },
	{ id: 'value', label: 'Value' },
	{ id: 'ttl', label: 'TTL' },
	{ id: 'proxied', label: 'Proxy' },
	{ id: 'modified', label: 'Modified' }
]
// The propagation checker queries these types, and a wildcard name can't be queried.
const PROPAGATION_TYPE_SET = new Set(PROPAGATION_TYPES)
const WEB_TYPES = new Set(['A', 'AAAA', 'CNAME'])
const DELETE_CONCURRENCY = 4
const RELATIVE_UNITS = [
	['year', 31_536_000],
	['month', 2_592_000],
	['week', 604_800],
	['day', 86_400],
	['hour', 3_600],
	['minute', 60]
]
const TABLE_META = { class: { tr: 'group/row hover:bg-accented/40 focus-within:bg-accented/40' } }
// The record quota warning shows from this share of the limit.
const QUOTA_WARNING_RATIO = 0.9
const USAGE_REFRESH_DELAY_MS = 1_000

const columns = [
	{ id: 'select', header: '', meta: { class: { th: 'w-10', td: 'w-10' } } },
	{ id: 'summary', header: 'Record', meta: { class: { td: 'w-full max-w-0 whitespace-normal' } } },
	{ id: 'type', header: 'Type', meta: { class: { th: 'w-px' } } },
	{ id: 'name', header: 'Name', meta: { class: { td: 'w-1/5 max-w-0' } } },
	{ id: 'value', header: 'Value', meta: { class: { td: 'max-w-0 min-w-40' } } },
	{ id: 'ttl', header: 'TTL', meta: { class: { th: 'w-px' } } },
	{ id: 'proxied', header: 'Proxy', meta: { class: { th: 'w-px' } } },
	{ id: 'modified', header: 'Modified', meta: { class: { th: 'w-36' } } },
	{ id: 'actions', header: '', meta: { class: { th: 'w-12', td: 'w-12' } } }
]

const route = useRoute()
const router = useRouter()
const notify = useNotify()
const { call } = useCfApi()
const { exec } = useCfCommands()
const { getRecordTypeColor, formatContent, formatTtl, getExpectedDnsValue } = useRecordTypes()

const zoneId = computed(() => String(route.params.zone_id || ''))
const zoneApi = useZone(zoneId)
const { zoneName, loading: zoneLoading, error: zoneError, access: zoneAccess } = zoneApi
// On a zone shared with this account, what its records level allows (own zones allow everything).
// The server checks the same; this only hides what would be refused.
const canEdit = computed(() => zoneApi.allowed('records', 'edit'))
const canDelete = computed(() => zoneApi.allowed('records', 'delete'))
const recordsApi = useZoneRecords(zoneId)
const { records, loading, loaded, partial, error: recordsError } = recordsApi

const partialMessage = computed(
	() =>
		recordsApi.partialMessage?.value ||
		'Cloudflare didn’t return every page of records, so this list is incomplete.'
)

useSeoMeta({ title: computed(() => (zoneName.value ? `DNS records · ${zoneName.value}` : 'DNS records')) })

watch(
	zoneId,
	(id) => {
		if (!id) return
		zoneApi.load()
		recordsApi.load()
	},
	{ immediate: true }
)

const refreshRecords = () => {
	recordsApi.refresh()
	if (loaded.value) refreshUsage(zoneId.value)
	if (zoneError.value) zoneApi.refresh()
}

const sentence = (text) => {
	const value = String(text || '').trim()
	return !value || /[.!?]$/.test(value) ? value : `${value}.`
}

// URL state: search, types, sort, page and page size all live in route.query.

const queryValue = (value) => {
	if (typeof value === 'string') return value
	return Array.isArray(value) && typeof value[0] === 'string' ? value[0] : ''
}

const search = computed(() => queryValue(route.query.search).trim())
const selectedTypes = computed(() => [
	...new Set(
		queryValue(route.query.types)
			.split(',')
			.map((type) => type.trim().toUpperCase())
			.filter(Boolean)
	)
])
const sort = computed(() => {
	const raw = queryValue(route.query.sort)
	const desc = raw.startsWith('-')
	const id = desc ? raw.slice(1) : raw
	return SORTABLE_COLUMNS.some((column) => column.id === id) ? { id, desc } : DEFAULT_SORT
})
const pageSize = computed(() => {
	const size = Number(queryValue(route.query.size))
	return PAGE_SIZES.includes(size) ? size : DEFAULT_PAGE_SIZE
})
const requestedPage = computed(() => {
	const value = Number.parseInt(queryValue(route.query.page), 10)
	return Number.isFinite(value) && value > 0 ? value : 1
})
const hasFilters = computed(() => Boolean(search.value || selectedTypes.value.length))

// The one place the list's URL state is written. replace() keeps filter tweaks out of the
// history, and everything reads route.query, so Back, Forward and closing the record panel
// all restore the same view.
const updateQuery = (changes) => {
	const current = route.query
	const kept = Object.entries(current).filter(([key]) => !(key in changes))
	const set = Object.entries(changes)
		.filter(([, value]) => value !== undefined && value !== null && value !== '')
		.map(([key, value]) => [key, String(value)])
	const query = Object.fromEntries([...kept, ...set])
	const unchanged =
		Object.keys(query).length === Object.keys(current).length &&
		Object.entries(query).every(([key, value]) => current[key] === value)
	if (!unchanged) router.replace({ query })
}

const setSearch = (value) => {
	const next = String(value || '').trim()
	if (next !== search.value) updateQuery({ search: next, page: undefined })
}
const setTypes = (types) => {
	const next = (types || []).join(',')
	if (next !== selectedTypes.value.join(',')) updateQuery({ types: next, page: undefined })
}
const setPage = (value) => updateQuery({ page: value > 1 ? value : undefined })
const setPageSize = (value) => updateQuery({ size: value === DEFAULT_PAGE_SIZE ? undefined : value, page: undefined })
const toggleSort = (id) => {
	const current = sort.value
	const desc = current.id === id ? !current.desc : id === 'modified'
	const isDefault = id === DEFAULT_SORT.id && desc === DEFAULT_SORT.desc
	updateQuery({ sort: isDefault ? undefined : `${desc ? '-' : ''}${id}`, page: undefined })
}

const searchInput = ref(search.value)
// Commits the box's value when the timer fires, so a late call after Clear filters or Back
// matches the URL instead of restoring the old term.
const commitSearch = useDebounceFn(() => setSearch(searchInput.value), 250)
// Back and Forward change the query without touching the box, so copy the value back in.
watch(search, (value) => {
	if (value !== searchInput.value.trim()) searchInput.value = value
})

// The Clear filters button disappears with the empty state, so move focus to the search box.
const clearFilters = () => {
	searchInput.value = ''
	updateQuery({ search: undefined, types: undefined, page: undefined })
	nextTick(() => searchField.value?.inputRef?.focus())
}

const sortIcon = (id) => {
	if (sort.value.id !== id) return 'i-lucide-arrow-up-down'
	return sort.value.desc ? 'i-lucide-arrow-down-wide-narrow' : 'i-lucide-arrow-up-narrow-wide'
}
const sortAriaLabel = ({ id, label }) =>
	sort.value.id === id
		? `${label}, sorted ${sort.value.desc ? 'descending' : 'ascending'}. Select to reverse.`
		: `Sort by ${label}`

// Rows

// Display fields are worked out once per list change rather than in every cell render.
const rows = computed(() =>
	records.value.map((record) => {
		const displayName = relativeName(record.name, zoneName.value)
		const value = formatContent(record)
		return {
			id: record.id,
			record,
			type: record.type,
			displayName,
			label: `${record.type} record ${displayName}`,
			value,
			priority: record.type === 'MX' && Number.isFinite(record.priority) ? record.priority : null,
			modified: Date.parse(record.modified_on) || 0,
			haystack: [record.name, displayName, record.content, value, record.comment]
				.filter(Boolean)
				.join('\n')
				.toLowerCase()
		}
	})
)

const filteredRows = computed(() => {
	const types = new Set(selectedTypes.value)
	const term = search.value.toLowerCase()
	return rows.value.filter((row) => (!types.size || types.has(row.type)) && (!term || row.haystack.includes(term)))
})

const collator = new Intl.Collator(LOCALE, { numeric: true, sensitivity: 'base' })
const byName = (a, b) => {
	if (a.displayName === b.displayName) return 0
	if (a.displayName === '@') return -1
	if (b.displayName === '@') return 1
	return collator.compare(a.displayName, b.displayName)
}
const COMPARATORS = {
	type: (a, b) => collator.compare(a.type, b.type) || byName(a, b),
	name: (a, b) => byName(a, b) || collator.compare(a.type, b.type),
	modified: (a, b) => a.modified - b.modified || byName(a, b)
}

const sortedRows = computed(() => {
	const compare = COMPARATORS[sort.value.id]
	const direction = sort.value.desc ? -1 : 1
	return [...filteredRows.value].sort((a, b) => compare(a, b) * direction)
})

const pageCount = computed(() => Math.max(1, Math.ceil(sortedRows.value.length / pageSize.value)))
// Clamped only for display and only once records have loaded, so a link to page 3 isn't
// rewritten to page 1 while the list is still arriving.
const page = computed(() => (loaded.value ? Math.min(requestedPage.value, pageCount.value) : requestedPage.value))
const pageRows = computed(() => sortedRows.value.slice((page.value - 1) * pageSize.value, page.value * pageSize.value))

const typeItems = computed(() => {
	const types = new Set(rows.value.map((row) => row.type))
	for (const type of selectedTypes.value) types.add(type)
	return [...types].sort(collator.compare).map((type) => ({ label: type, value: type }))
})

const countLabel = computed(() =>
	hasFilters.value
		? `${formatNumber(sortedRows.value.length)} of ${plural(rows.value.length, 'record')}`
		: quota.value?.used === rows.value.length && !partial.value
			? `${formatNumber(quota.value.used)} of ${plural(quota.value.limit, 'record')}`
			: plural(rows.value.length, 'record')
)

const rangeLabel = computed(() => {
	const total = sortedRows.value.length
	const start = (page.value - 1) * pageSize.value + 1
	const end = Math.min(page.value * pageSize.value, total)
	return `${formatNumber(start)}–${formatNumber(end)} of ${formatNumber(total)}`
})

// Record quota: Cloudflare's count against the zone's limit, loaded with the list and again
// whenever its length changes, so creates, deletes, imports and scans show up. Quiet: a
// failure, or a zone on an account-wide quota (no zone limit), just hides the figure.

// Tagged with its zone; an answer is kept only if it's the newest and the zone hasn't changed.
const usage = ref(null)
let usageToken = 0

const loadUsage = async (zone) => {
	if (!zone || zone !== zoneId.value) return
	const token = ++usageToken
	const isCurrent = () => token === usageToken && zone === zoneId.value
	try {
		const response = await exec('dns usage account get', { zone, target: 'zone' })
		if (!isCurrent()) return
		const { record_usage: used, record_quota: limit } = response?.result || {}
		usage.value = Number.isFinite(used) && Number.isFinite(limit) && limit > 0 ? { zone, used, limit } : null
	} catch {
		if (isCurrent()) usage.value = null
	}
}
const refreshUsage = useDebounceFn(loadUsage, USAGE_REFRESH_DELAY_MS)

watch(
	() => (loaded.value ? `${zoneId.value}:${records.value.length}` : ''),
	(key) => {
		if (!key) return
		// The first figure for a zone loads straight away; later ones wait for edits to settle.
		if (usage.value?.zone === zoneId.value) refreshUsage(zoneId.value)
		else loadUsage(zoneId.value)
	},
	{ immediate: true }
)

const quota = computed(() => (usage.value?.zone === zoneId.value ? usage.value : null))
const quotaWarning = computed(() => {
	const value = quota.value
	if (!value || value.used < value.limit * QUOTA_WARNING_RATIO) return null
	const zone = zoneName.value || 'This zone'
	const limit = formatNumber(value.limit)
	if (value.used >= value.limit) {
		return {
			title: `${zone} has reached its limit of ${limit} records`,
			description: 'Delete records before adding or importing more.'
		}
	}
	return {
		title: `${zone} is close to its record limit`,
		description: `${plural(value.limit - value.used, 'record')} remaining before new records are refused.`
	}
})

const emptyState = computed(() => {
	if (hasFilters.value) {
		return {
			icon: 'i-lucide-search-x',
			title: 'No matching records',
			actions: [
				{
					label: 'Clear filters',
					icon: 'i-lucide-x',
					color: 'neutral',
					variant: 'outline',
					onClick: clearFilters
				}
			]
		}
	}
	if (!canEdit.value) {
		return { icon: 'i-lucide-list', title: `${zoneName.value || 'This zone'} has no DNS records` }
	}
	return {
		icon: 'i-lucide-list',
		title: `${zoneName.value || 'This zone'} has no DNS records`,
		actions: [
			{ label: 'Add record', icon: 'i-lucide-plus', to: createLink.value },
			{
				label: 'Paste records',
				icon: 'i-lucide-clipboard-paste',
				color: 'neutral',
				variant: 'outline',
				onClick: () => openChecker('paste')
			},
			{
				label: 'Scan for records',
				icon: 'i-lucide-scan-search',
				color: 'neutral',
				variant: 'outline',
				onClick: openScan
			},
			{
				label: 'Import zone file',
				icon: 'i-lucide-upload',
				color: 'neutral',
				variant: 'outline',
				onClick: openImport
			}
		]
	}
})

// Relative dates, refreshed every minute

const now = useNow({ interval: 60_000 })
const relativeTime = new Intl.RelativeTimeFormat(LOCALE, { numeric: 'auto' })
const formatRelative = (timestamp) => {
	const seconds = Math.round((timestamp - now.value.getTime()) / 1000)
	for (const [unit, size] of RELATIVE_UNITS) {
		if (Math.abs(seconds) >= size) return relativeTime.format(Math.trunc(seconds / size), unit)
	}
	return relativeTime.format(0, 'second')
}

// Columns

const isMobile = useBreakpoints(breakpointsTailwind).smaller('sm')
// Use the available width after the resizable sidebar, even when the table hasn't loaded.
const toolbar = useTemplateRef('toolbar')
const { width: toolbarWidth } = useElementSize(toolbar)
const compact = computed(() => (toolbarWidth.value ? toolbarWidth.value < 780 : isMobile.value))
// Below this the button moves to the More menu, so the zone name keeps its space.
const pasteInToolbar = computed(() => toolbarWidth.value >= 900)
const hiddenColumns = useLocalStorage(STORAGE_KEYS.recordsHiddenColumns, [])
const isHidden = (id) => Array.isArray(hiddenColumns.value) && hiddenColumns.value.includes(id)

// Phones get one stacked column instead of crushed ones. Name and actions can't be hidden.
const columnVisibility = computed(() => {
	if (compact.value) {
		return {
			select: canDelete.value,
			summary: true,
			type: false,
			name: false,
			value: false,
			ttl: false,
			proxied: false,
			modified: false
		}
	}
	return {
		select: canDelete.value,
		summary: false,
		...Object.fromEntries(HIDEABLE_COLUMNS.map(({ id }) => [id, !isHidden(id)]))
	}
})

const columnItems = computed(() =>
	HIDEABLE_COLUMNS.map(({ id, label }) => ({
		label,
		type: 'checkbox',
		checked: !isHidden(id),
		onUpdateChecked: (checked) => {
			const hidden = (Array.isArray(hiddenColumns.value) ? hiddenColumns.value : []).filter((item) => item !== id)
			hiddenColumns.value = checked ? hidden : [...hidden, id]
		},
		onSelect: (event) => event.preventDefault()
	}))
)

// Links and shortcuts

const recordsPath = computed(() => `/zones/${zoneId.value}/records`)
const createLink = computed(() => ({ path: `${recordsPath.value}/create`, query: route.query }))
const editLink = (recordId) => ({ path: `${recordsPath.value}/${recordId}`, query: route.query })
const panelOpen = computed(() => route.path.replace(/\/+$/, '') !== recordsPath.value)

const searchField = ref(null)
defineShortcuts({
	'/': () => {
		if (panelOpen.value) return
		searchField.value?.inputRef?.focus()
	}
})

// Selection

const rowSelection = ref({})
const getRowId = (row) => row.id

const selectedRows = computed(() => sortedRows.value.filter((row) => rowSelection.value[row.id]))
const selectedOnOtherPages = computed(
	() => selectedRows.value.length - pageRows.value.filter((row) => rowSelection.value[row.id]).length
)
const canSelectAllMatching = computed(() => selectedRows.value.length < sortedRows.value.length)
const selectAllLabel = computed(
	() => `Select all ${formatNumber(sortedRows.value.length)} ${hasFilters.value ? 'matching' : 'records'}`
)
const selectionLabel = computed(() => {
	const base = `${formatNumber(selectedRows.value.length)} selected`
	return selectedOnOtherPages.value > 0 ? `${base}, ${formatNumber(selectedOnOtherPages.value)} on other pages` : base
})

// Both toolbar buttons can disappear when pressed, so focus moves somewhere that stays.
const clearSelectionButton = useTemplateRef('clearSelectionButton')
const selectAllMatching = () => {
	rowSelection.value = Object.fromEntries(sortedRows.value.map((row) => [row.id, true]))
	nextTick(() => clearSelectionButton.value?.$el?.focus())
}
const clearSelection = () => {
	rowSelection.value = {}
}
const clearSelectionFromToolbar = () => {
	clearSelection()
	nextTick(() => searchField.value?.inputRef?.focus())
}

// A selection made under one filter mustn't quietly include records the new filter hides.
watch([search, () => selectedTypes.value.join(',')], clearSelection)

// Forget records that were deleted elsewhere, such as from the record panel.
watch(records, (list) => {
	const present = new Set(list.map((record) => record.id))
	const current = rowSelection.value
	if (Object.keys(current).some((id) => !present.has(id))) {
		rowSelection.value = Object.fromEntries(Object.entries(current).filter(([id]) => present.has(id)))
	}
})

// Row actions

const copyValue = (row) => notify.copy(row.value, 'Value')

// Keyed by record id, so a refresh or another toggle can't reset a switch that is still saving.
const pendingProxy = ref({})
const proxiedState = (record) =>
	record.id in pendingProxy.value ? pendingProxy.value[record.id] : Boolean(record.proxied)

const setProxied = async (row, value) => {
	const { id } = row
	const zone = zoneId.value
	if (id in pendingProxy.value) return
	pendingProxy.value = { ...pendingProxy.value, [id]: value }
	try {
		const response = await call(
			'patch_record',
			{ currZone: zone, currDnsRecord: id, patch: { proxied: value } },
			{ fallback: 'Cloudflare didn’t change the proxy setting' }
		)
		if (response?.result?.id) recordsApi.upsert(response.result, zone)
	} catch (error) {
		notify.error(`Couldn’t turn the proxy ${value ? 'on' : 'off'} for ${row.displayName}`, error)
	} finally {
		const { [id]: _settled, ...rest } = pendingProxy.value
		pendingProxy.value = rest
	}
}

const propagationLink = (record) => {
	const query = { name: record.name, type: record.type, zone: zoneId.value }
	// Proxied records answer with Cloudflare's addresses, so there's no value to compare.
	if (record.proxied) {
		query.proxied = '1'
	} else {
		const expected = getExpectedDnsValue(record)
		if (expected) query.expected = expected
	}
	return { path: '/tools/propagation', query }
}

const rowActions = (row) => {
	const { record } = row
	const isWildcard = record.name.includes('*')
	const items = [
		canEdit.value
			? { label: 'Edit', icon: 'i-lucide-pencil', to: editLink(record.id) }
			: { label: 'View details', icon: 'i-lucide-panel-right-open', to: editLink(record.id) },
		{ label: 'Copy value', icon: 'i-lucide-copy', disabled: !row.value, onSelect: () => copyValue(row) }
	]
	if (!isWildcard && CHECK_TYPES.includes(record.type)) {
		items.splice(1, 0, {
			label: 'Check record',
			icon: 'i-lucide-list-checks',
			onSelect: () => openChecker('record', record)
		})
	}
	// The stacked phone layout and a hidden Proxy column have no switch, so offer it here.
	if (canEdit.value && record.proxiable && columnVisibility.value.proxied !== true) {
		const proxied = proxiedState(record)
		items.push({
			label: proxied ? 'Turn proxy off' : 'Turn proxy on',
			icon: proxied ? 'i-lucide-cloud-off' : 'i-lucide-cloud',
			disabled: record.id in pendingProxy.value,
			onSelect: () => setProxied(row, !proxied)
		})
	}
	if (PROPAGATION_TYPE_SET.has(record.type) && !isWildcard) {
		items.push({ label: 'Check propagation', icon: 'i-lucide-radar', to: propagationLink(record) })
	}
	if (WEB_TYPES.has(record.type) && !isWildcard) {
		items.push({
			label: 'Open in browser',
			icon: 'i-lucide-external-link',
			to: `https://${record.name}`,
			target: '_blank'
		})
	}
	if (!canDelete.value) return [items]
	return [items, [{ label: 'Delete', icon: 'i-lucide-trash-2', color: 'error', onSelect: () => openDelete([row]) }]]
}

// Delete

const deleteOpen = ref(false)
const deleteTargets = ref([])
const deleteFailures = ref({})
const deleteSummary = ref(null)
const deleting = ref(false)
const deleteDone = ref(0)

const openDelete = (targets) => {
	if (!targets.length) return
	deleteTargets.value = [...targets]
	deleteFailures.value = {}
	deleteSummary.value = null
	deleteDone.value = 0
	deleteOpen.value = true
}

const deleteTitle = computed(() =>
	deleteTargets.value.length === 1
		? `Delete ${deleteTargets.value[0].label}?`
		: `Delete ${plural(deleteTargets.value.length, 'record')}?`
)
const deleteDescription = computed(
	() =>
		`This permanently removes ${deleteTargets.value.length === 1 ? 'the record' : 'these records'} from ${zoneName.value || 'this zone'}.`
)
const deleteButtonLabel = computed(() => {
	const total = deleteTargets.value.length
	if (deleting.value) return `Deleting ${formatNumber(deleteDone.value)} of ${formatNumber(total)}…`
	if (deleteSummary.value) return total === 1 ? 'Try again' : `Try ${plural(total, 'record')} again`
	return total === 1 ? 'Delete record' : `Delete ${plural(total, 'record')}`
})

const confirmDelete = async () => {
	const targets = deleteTargets.value
	const zone = zoneId.value
	if (!targets.length || deleting.value) return

	deleting.value = true
	deleteDone.value = 0
	deleteSummary.value = null
	deleteFailures.value = {}

	const deleted = []
	const failures = {}
	const queue = [...targets]
	const worker = async () => {
		while (queue.length) {
			const target = queue.shift()
			try {
				await call(
					'delete_record',
					{ currZone: zone, currDnsRecord: target.id },
					{ fallback: 'Cloudflare didn’t delete this record' }
				)
				deleted.push(target.id)
			} catch (error) {
				failures[target.id] = describeError(error, 'Cloudflare didn’t delete this record')
			} finally {
				deleteDone.value += 1
			}
		}
	}
	// A few at a time: enough to be quick on large selections without tripping rate limits.
	await Promise.all(Array.from({ length: Math.min(DELETE_CONCURRENCY, targets.length) }, worker))

	// Removing them from the shared list also drops them from the selection; failures stay selected.
	if (deleted.length) recordsApi.remove(deleted, zone)
	deleting.value = false

	const failedTargets = targets.filter((target) => failures[target.id])
	if (!failedTargets.length) {
		deleteOpen.value = false
		notify.success(
			targets.length === 1 ? `Deleted ${targets[0].label}` : `Deleted ${plural(targets.length, 'record')}`,
			zoneName.value || undefined
		)
		return
	}

	const stillSelected = failedTargets.some((target) => rowSelection.value[target.id])
	deleteTargets.value = failedTargets
	deleteFailures.value = failures
	deleteSummary.value = {
		title: deleted.length
			? `Deleted ${formatNumber(deleted.length)} of ${plural(targets.length, 'record')}`
			: `Couldn’t delete ${targets.length === 1 ? 'this record' : plural(targets.length, 'record')}`,
		description: `${failedTargets.length === 1 ? 'The record below is' : `The ${formatNumber(failedTargets.length)} records below are`} still in the zone${stillSelected ? ' and still selected' : ''}.`
	}
}

// Import and export

const importOpen = ref(false)
const importFile = ref(null)
const readingFile = ref(false)
const importText = ref('')
const importProxied = ref(false)
const importing = ref(false)
const importNotice = ref(null)

const openImport = () => {
	importNotice.value = null
	importOpen.value = true
}

watch(importFile, async (file) => {
	importNotice.value = null
	importText.value = ''
	readingFile.value = Boolean(file)
	if (!file) return
	try {
		const text = await file.text()
		if (file === importFile.value) importText.value = text
	} catch {
		if (file !== importFile.value) return
		importNotice.value = {
			color: 'error',
			title: 'Couldn’t read that file',
			description: 'Choose a plain-text file or paste the records.'
		}
	} finally {
		if (file === importFile.value) readingFile.value = false
	}
})

const importZone = async () => {
	if (readingFile.value || !importText.value.trim() || importing.value) return
	importing.value = true
	importNotice.value = null
	try {
		const response = await call(
			'import_zone',
			{ currZone: zoneId.value, zoneFile: importText.value, proxied: importProxied.value },
			{ fallback: 'Cloudflare couldn’t import that zone file' }
		)
		const added = Number(response?.result?.recs_added) || 0
		const parsed = Number(response?.result?.total_records_parsed) || 0
		const title = `Added ${formatNumber(added)} of ${plural(parsed, 'record')}`
		recordsApi.refresh()

		if (added > 0) {
			notify.success(title, zoneName.value || undefined)
			importOpen.value = false
			importFile.value = null
			importText.value = ''
			importProxied.value = false
			return
		}

		importNotice.value = {
			color: 'warning',
			title,
			description: 'Check for duplicate records before importing again.'
		}
	} catch (error) {
		importNotice.value = {
			color: 'error',
			title: 'Couldn’t import the zone file',
			description: describeError(error, 'Try again in a moment.')
		}
	} finally {
		importing.value = false
	}
}

const zoneAction = ref('')
const manualCopyOpen = ref(false)
const manualConfig = ref('')
const copyButton = useTemplateRef('copyButton')
const moreButton = useTemplateRef('moreButton')
const configField = useTemplateRef('configField')
const finishManualCopy = () => {
	manualConfig.value = ''
	const trigger = copyButton.value || moreButton.value
	trigger?.$el?.focus()
}
const selectConfig = () => {
	const field = configField.value?.textareaRef
	field?.focus()
	field?.select()
}

// Both actions use the full native export. A filtered or incomplete table isn't a zone file.
const fetchZoneFile = async (zone) => {
	const response = await call(
		'export_zone',
		{ currZone: zone },
		{ fallback: 'Couldn’t load the zone file. Try again.' }
	)
	const file = response?.result?.zoneFile
	if (typeof file !== 'string' || !file.trim()) throw new Error('No zone file was returned. Try again.')
	if (zone !== zoneId.value) throw new Error('The selected zone changed.')
	return file
}

const exportZone = async (action) => {
	if (zoneAction.value) return
	zoneAction.value = action
	const zone = zoneId.value
	const filename = `${zoneName.value || zone}.zone`
	try {
		const file = fetchZoneFile(zone)
		if (action === 'copy') {
			await notify.copy(file, 'Zone config', {
				onBlocked: (text) => {
					if (zone !== zoneId.value) return
					manualConfig.value = text
					manualCopyOpen.value = true
				}
			})
			return
		}
		const url = URL.createObjectURL(new Blob([await file], { type: 'text/plain' }))
		const link = document.createElement('a')
		link.href = url
		link.download = filename
		document.body.append(link)
		link.click()
		link.remove()
		// Revoking in the same tick can cancel the download in some browsers.
		setTimeout(() => URL.revokeObjectURL(url), 0)
		notify.success(`Downloading ${filename}`)
	} catch (error) {
		if (zone === zoneId.value)
			notify.error(action === 'copy' ? 'Couldn’t copy the zone config' : 'Couldn’t export the zone file', error)
	} finally {
		zoneAction.value = ''
	}
}

const moreItems = computed(() => {
	const actions = []
	if (compact.value) {
		actions.push(
			{
				label: 'Copy zone config',
				icon: 'i-lucide-copy',
				disabled: Boolean(zoneAction.value),
				onSelect: () => exportZone('copy')
			},
			{
				label: 'Export zone file',
				icon: 'i-lucide-download',
				disabled: Boolean(zoneAction.value),
				onSelect: () => exportZone('download')
			}
		)
	}
	if (aiAvailable.value)
		actions.push({
			label: 'Ask AI about DNS',
			icon: 'i-lucide-message-circle',
			onSelect: () => openChecker('chat')
		})
	if (!canEdit.value)
		actions.push({
			label: 'Check instructions',
			icon: 'i-lucide-clipboard-paste',
			onSelect: () => openChecker('instructions')
		})
	else if (!pasteInToolbar.value)
		actions.push({
			label: 'Paste records',
			icon: 'i-lucide-clipboard-paste',
			onSelect: () => openChecker('paste')
		})
	actions.push({ label: 'Check email DNS', icon: 'i-lucide-mail-check', onSelect: () => openChecker('email') })
	if (canEdit.value) {
		actions.push(
			{ label: 'Import zone file', icon: 'i-lucide-upload', onSelect: openImport },
			{ label: 'Scan for records', icon: 'i-lucide-scan-search', onSelect: openScan }
		)
	}
	const tools = [
		{
			label: 'DNS lookup',
			icon: 'i-lucide-text-search',
			disabled: !zoneName.value,
			to: { path: '/tools/dns-lookup', query: { name: zoneName.value, type: 'ALL', zone: zoneId.value } }
		}
	]
	if (compact.value)
		tools.push({
			label: 'Refresh records',
			icon: 'i-lucide-refresh-cw',
			disabled: loading.value,
			onSelect: refreshRecords
		})
	return actions.length ? [actions, tools] : [tools]
})

// Record scan: looks for common records at the domain's current DNS provider.

const scanOpen = ref(false)
const openScan = () => {
	scanOpen.value = true
}

// Results belong to one zone, so the panel doesn't stay open across a zone switch.
watch(zoneId, () => {
	aiOpen.value = false
	scanOpen.value = false
	manualCopyOpen.value = false
	manualConfig.value = ''
	importOpen.value = false
	importFile.value = null
	importText.value = ''
	importProxied.value = false
	importNotice.value = null
	clearSelection()
})

// The local checker and provider table parser also work without an AI connection.
const aiInitial = shallowRef({})
const openChecker = (mode, record) => {
	aiInitial.value = { mode, record }
	aiOpen.value = true
}

const aiStatus = useState('dns-ai-editor-status', () => null)
const aiAvailable = computed(() => aiStatus.value?.available === true)
const aiOpen = ref(false)
watch(panelOpen, (active) => {
	if (active) aiOpen.value = false
})

onMounted(async () => {
	if (aiStatus.value) return
	try {
		const response = await call('ai_dns_editor/status', {})
		aiStatus.value = response?.result || null
	} catch {
		// Keep the local checks available.
	}
})
</script>
