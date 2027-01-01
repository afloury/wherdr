<script setup lang="ts">
// The usage window's History: what used the most memory or CPU over a period, in every project
// (GET /api/pm/usage-history). Loaded only once opened.
import type { UsageHistory, UsageRange, UsageTop } from '#shared/pm/usageHistory'
import { gb } from '#shared/pm/memory'

const periods = computed(() => {
  const items: { label: string, value: UsageRange }[] = [{ label: tl('24 hours'), value: '24h' }, { label: tl('7 days'), value: '7d' }]
  if (usageHistoryDaysSetting.value > 7) items.push({ label: tl('30 days'), value: '30d' })
  return items
})
const range = ref<UsageRange>('24h')
watch(usageHistoryDaysSetting, (days) => { if (days <= 7 && range.value === '30d') range.value = '24h' })
const metrics = [{ label: tl('Memory'), value: 'mb' }, { label: tl('CPU'), value: 'cores' }]
const metric = ref('mb')
const all = ref(false)
const history = shallowRef<UsageHistory>()
const error = ref('')
const loading = ref(false)
let asked = 0
async function load() {
  const mine = ++asked
  loading.value = true
  error.value = ''
  try {
    const got = await api<UsageHistory>(`/api/pm/usage-history?range=${range.value}`, undefined, AbortSignal.timeout(8000))
    if (mine === asked) history.value = got
  } catch (e) { if (mine === asked) error.value = (e as Error).message }
  finally { if (mine === asked) loading.value = false }
}
watch(range, () => { all.value = false; void load() }, { immediate: true })
onBeforeUnmount(() => { asked++ })

// The server lists the highest memory peaks first.
const ranked = computed(() => {
  const top = history.value?.top ?? []
  return metric.value === 'mb' ? top : [...top].sort((a, b) => (b.cpuHours ?? -1) - (a.cpuHours ?? -1))
})
const rows = computed(() => (all.value ? ranked.value : ranked.value.slice(0, 10)))
const name = (row: UsageTop) => (row.task ? row.title : coordinatorNameOf(row.id) || row.id)
</script>

<template>
  <section class="history" :aria-busy="loading">
    <SettingsChoice v-model="range" :label="tl('Period')" :items="periods" />
    <h3>{{ tl('Used the most, in every project') }}</h3>
    <SettingsChoice v-model="metric" :label="tl('Rank by')" :items="metrics" />
    <p v-if="error" role="alert">{{ error }} <UButton color="neutral" variant="link" class="retry" @click="load">{{ t('Try again') }}</UButton></p>
    <template v-if="!history">
      <template v-if="loading">
        <USkeleton v-for="i in 3" :key="i" class="row-skel" />
      </template>
    </template>
    <p v-else-if="!history.top.length">{{ tl('No readings in this period.') }}</p>
    <div v-else>
      <p class="row mono-label"><span /><span>{{ metric === 'mb' ? tl('Average') : tl('CPU hours') }}</span><span>{{ tl('Peak') }}</span></p>
      <p v-for="row in rows" :key="`${row.id}:${row.machine}`" class="row entry" data-testid="usage-top">
        <span><ProjectBadge v-if="row.task" v-bind="taskBadgeOf(row.id)" /> {{ name(row) }} <small>{{ row.machine }}</small></span>
        <b>{{ metric === 'mb' ? gb(row.mb) : row.cpuHours?.toFixed(1) ?? '–' }}</b>
        <b>{{ metric === 'mb' ? gb(row.mbPeak) : row.coresPeak === undefined ? '–' : coresText(row.coresPeak) }}</b>
      </p>
      <UButton v-if="!all && ranked.length > 10" class="mono-btn show-all" color="neutral" variant="outline" @click="all = true">{{ tl('Show all') }}</UButton>
    </div>
  </section>
</template>

<style scoped>
.history { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; overflow-wrap: anywhere; font-size: 14px; }
p, h3 { margin: 0; }
h3 { font-weight: 600; }
.row-skel, .retry, .show-all { min-height: 44px; }
.show-all { margin-top: 8px; }
.row { display: grid; grid-template-columns: minmax(0, 1fr) 74px 84px; gap: 6px; align-items: center; padding: 6px 0; text-align: right; }
.entry { min-height: 44px; border-top: 1px solid var(--line); }
.row > span:first-child { min-width: 0; text-align: left; }
.row small { display: block; color: var(--muted); font: 12px/1.4 var(--mono); }
.row b { font: 600 12px/1.4 var(--mono); font-variant-numeric: tabular-nums; }
.history :deep(.project-badge) { max-width: 100%; white-space: normal; }
</style>
