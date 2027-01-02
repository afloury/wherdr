<script setup lang="ts">
import type { SessionCleanup } from '#shared/sessionCleanup'

const cleanup = shallowRef<SessionCleanup>()
const saving = ref(false)
const loadError = ref('')
const saveError = ref('')

function machineLabel(key: string) {
  const machine = machines.value.find(m => m.key === key)
  return machine?.local || !key ? hostLabel.value || t('This machine') : machine?.label || key
}

let reading = false
let revision = 0
async function load() {
  if (reading || saving.value) return
  reading = true
  const before = revision
  if (!cleanup.value) loadError.value = ''
  try {
    const data = await api<SessionCleanup>('/api/pm/session-cleanup')
    if (before !== revision) return // A switch change supersedes an in-flight refresh.
    cleanup.value = data
    loadError.value = ''
  } catch (e) {
    if (before === revision) loadError.value = (e as Error).message
  } finally { reading = false }
}

async function toggle(enabled: boolean) {
  if (saving.value) return
  revision++
  saving.value = true
  saveError.value = ''
  loadError.value = ''
  try { cleanup.value = await api<SessionCleanup>('/api/pm/session-cleanup', { enabled }) }
  catch (e) { saveError.value = (e as Error).message }
  finally { saving.value = false }
}

let timer: ReturnType<typeof setInterval>
onMounted(() => {
  void load()
  timer = setInterval(() => { if (pageVisible.value) void load() }, 10_000)
})
watch(pageVisible, visible => { if (visible) void load() })
onUnmounted(() => clearInterval(timer))
</script>

<template>
  <div class="settings-group" data-testid="session-cleanup">
    <h3>{{ t('Session cleanup') }}</h3>
    <label v-if="cleanup || !loadError" class="settings-toggle cleanup-toggle">
      <span><b>{{ t('Clean up when sessions end') }}</b><small>{{ t('Removes the clean, pushed checkouts and the temporary files that a session started by wherdr created. New sessions only; branches stay.') }}</small></span>
      <SettingsSkeleton v-if="!cleanup" kind="switch" />
      <USwitch v-else :model-value="cleanup.enabled" :disabled="saving" size="xl" :aria-label="t('Clean up when sessions end')" @update:model-value="toggle" />
    </label>
    <SettingsSkeleton v-if="loadError" :error="loadError" @retry="load" />
    <p v-if="saveError" class="form-error" role="alert">{{ t(saveError) }}</p>
    <template v-if="cleanup?.kept.length">
      <h3 class="kept-heading">{{ t('Kept') }}</h3>
      <ul class="settings-card kept-list">
        <li v-for="(item, index) in cleanup.kept" :key="index">
          {{ tl(`${machineLabel(item.machine)} · ${item.name}`) }}
          <small class="muted">{{ t(item.reason) }}</small>
        </li>
      </ul>
    </template>
  </div>
</template>

<style scoped>
.cleanup-toggle { min-height: 66px; }
.settings-group .kept-heading { margin-top: 25px; }
.kept-list { padding: 0; }
.kept-list li { padding: 13px 16px; font-size: 15px; overflow-wrap: anywhere; }
.kept-list li + li { border-top: 1px solid var(--line); }
.kept-list small { display: block; margin-top: 3px; font-size: 13px; }
</style>
