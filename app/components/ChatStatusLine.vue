<script setup lang="ts">
// The agent's live line under the conversation ("✻ Orbiting…", omp's step,
// "Waiting for your reply", "1 shell running in the background"). It reads the line itself through `get`, so a new
// verb on each push re-renders this line and not every message above it.
import type { BackgroundJob } from '#shared/types'

// `background`: Claude's own count of its jobs ("1 shell"), when `jobs` is set.
type ChatStatus = { typing: boolean, text: string, verb?: boolean, omp?: boolean, since?: number | null, error?: boolean, calm?: boolean, jobs?: boolean, background?: string }
const props = defineProps<{ get: () => ChatStatus | null, paneId?: string }>()
// `jobs`: the line opens the background jobs' sheet (BackgroundJobsSheet.vue).
const emit = defineEmits<{ jobs: [] }>()
const status = computed(() => props.get())

// Exactly one job: the line names it (a shell by its description, an agent or a monitor by
// its own), read once each time Claude's count changes. Several, or a shell without one: the count.
const name = ref('')
const one = computed(() => (status.value?.jobs && /^1 /.test(status.value.background || '') ? status.value.background! : ''))
const nameOf = (j: BackgroundJob) => j.title || (j.kind === 'shell' ? '' : j.command)
let asked = 0
watch([one, () => props.paneId], async ([o, pane]) => {
  const mine = ++asked
  name.value = ''
  if (!o || !pane) return
  try {
    const { jobs } = await api<{ jobs: BackgroundJob[] }>(`/api/jobs?pane=${encodeURIComponent(pane)}`)
    if (mine === asked && jobs.length === 1) name.value = nameOf(jobs[0]!)
  } catch { /* the count stays */ }
}, { immediate: true })
</script>

<template>
  <div v-if="status" class="chat-status" :class="{ typing: status.typing, waiting: !status.typing && !status.calm, calm: status.calm }">
    <!-- Claude's verb and omp's step have their own spinner: no extra state dot. -->
    <span v-if="status.verb" class="claude-verb-line"><ClaudeSpinner /><UChatShimmer :text="status.text" :duration="2.4" class="claude-verb" /></span>
    <span v-else-if="status.omp" class="omp-step-line"><OmpSpinner :since="status.since"><UChatShimmer :text="status.text" :duration="2.4" class="omp-step" /></OmpSpinner></span>
    <button v-else-if="status.jobs && name" type="button" class="chat-status-open" @click="emit('jobs')"><i class="status-dot" /><span class="chat-status-job"><span class="chat-status-name">{{ name }}</span> {{ t('running in the background') }}</span></button>
    <button v-else-if="status.jobs" type="button" class="chat-status-open" @click="emit('jobs')"><i class="status-dot" /><span>{{ status.text }}</span></button>
    <template v-else>
      <i class="status-dot" />
      <UChatShimmer v-if="status.typing" :text="status.text" :duration="2.4" />
      <span v-else>{{ status.text }}</span>
    </template>
  </div>
</template>
