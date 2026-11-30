<script setup lang="ts">
// Claude Code's background jobs (WHR-625), opened from the conversation's
// "1 shell running in the background" line: each job's command, its latest
// output and Stop, which goes through Claude's own Background dialog.
import type { BackgroundJob } from '#shared/types'

const props = defineProps<{ paneId: string }>()
const open = defineModel<boolean>('open', { default: false })
const jobs = ref<BackgroundJob[] | null>(null)
const error = ref('')
const stopping = ref<string | null>(null)
let timer: ReturnType<typeof setTimeout> | null = null
// The clock of the elapsed times, moved on each refresh.
const now = ref(Date.now())

async function load() {
  if (timer) clearTimeout(timer)
  timer = null
  try {
    jobs.value = (await api<{ jobs: BackgroundJob[] }>(`/api/jobs?pane=${encodeURIComponent(props.paneId)}`)).jobs
    error.value = ''
    now.value = Date.now()
  } catch (e) { error.value = (e as Error).message }
  if (open.value) timer = setTimeout(load, 2000)
}
watch(open, (v) => {
  if (v) { jobs.value = null; error.value = ''; void load() } else if (timer) { clearTimeout(timer); timer = null }
}, { immediate: true })
onBeforeUnmount(() => { if (timer) clearTimeout(timer) })

const KIND = { shell: 'Shell', agent: 'Agent', teammate: 'Teammate', monitor: 'Monitor' } as const
function since(at: number | null) {
  if (!at) return ''
  const s = Math.max(0, Math.round((now.value - at) / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`
}

async function stop(j: BackgroundJob) {
  if (!(await askConfirm(t('Stop this job? Claude Code stops it from its Background list.'), t('Stop'), 'error', j.command))) return
  stopping.value = j.id
  try {
    await api('/api/jobs', { pane_id: props.paneId, id: j.id })
    toast(t('Job stopped'))
    jobs.value = jobs.value?.filter(x => x.id !== j.id) ?? null
  } catch (e) { toast((e as Error).message, true) } finally { stopping.value = null }
  void load()
}
</script>

<template>
  <AppSheet v-model:open="open" :title="t('Background jobs')" wide>
    <div class="bg-jobs">
      <template v-if="jobs === null && !error">
        <USkeleton v-for="i in 2" :key="i" class="bg-job-skel" />
      </template>
      <p v-else-if="error && !jobs" class="bg-jobs-note">{{ error }} <UButton color="neutral" variant="link" @click="load">{{ t('Try again') }}</UButton></p>
      <p v-else-if="!jobs?.length" class="bg-jobs-note">{{ t('No job left running in the background.') }}</p>
      <section v-for="j in jobs" v-else :key="j.id" class="bg-job">
        <div class="bg-job-head">
          <span class="bg-job-kind">{{ t(KIND[j.kind]) }}<template v-if="j.startedAt"> · {{ since(j.startedAt) }}</template></span>
          <UButton icon="i-herdr-stop" color="error" variant="outline" size="sm" class="bg-job-stop" :loading="stopping === j.id" :disabled="!!stopping" @click="stop(j)">{{ t('Stop') }}</UButton>
        </div>
        <code class="bg-job-cmd">{{ j.command || j.id }}</code>
        <pre v-if="j.lines.length" class="bg-job-out">{{ j.lines.join('\n') }}</pre>
        <p v-else class="bg-job-empty">{{ t('No output yet') }}</p>
      </section>
    </div>
  </AppSheet>
</template>
