<script setup lang="ts">
// None, All or Custom, for the default and for an exception. The switches show only
// under Custom, and are kept while another is chosen.
import { NOTIFICATION_EVENTS, NOTIFICATION_LEVELS, chooseLevel, type NotificationChoice, type NotificationEvent, type NotificationLevel } from '#shared/notificationRules'
// types: the ones an exception can get. examples: a Send example button under each switch.
const { muted, level, custom, types = NOTIFICATION_EVENTS } = defineProps<{ level: NotificationLevel, custom: NotificationEvent[], label: string, muted?: boolean, types?: readonly NotificationEvent[], examples?: boolean }>()
const emit = defineEmits<{ change: [choice: NotificationChoice] }>()
const current = computed(() => muted ? 'none' : level)
const items = computed(() => NOTIFICATION_LEVELS.map(l => ({ label: levelLabel(l), value: l, icon: levelIcons[l],
  description: l === 'none' ? t('No push is sent.') : l === 'all' ? t('Every type sends a push.')
    : types.some(e => custom.includes(e)) ? t('Only the types switched on below send a push.') : t('Every type below is off: no push is sent.') })))
function pick(value: NotificationLevel | undefined) { if (value) emit('change', chooseLevel(value, custom)) }
const sending = ref<NotificationEvent>()
async function example(event: NotificationEvent) {
  sending.value = event
  await sendExample(event)
  sending.value = undefined
}
function toggle(event: NotificationEvent, on: boolean) {
  emit('change', chooseLevel('custom', NOTIFICATION_EVENTS.filter(e => e === event ? on : custom.includes(e))))
}
</script>

<template>
  <div class="notification-level">
    <SettingsChoice :model-value="current" :items="items" :label="label" data-testid="notification-level" @update:model-value="pick" />
    <div v-if="current === 'custom'">
      <template v-for="event in types" :key="event">
        <label class="settings-toggle" :data-testid="`notification-type-${event}`">
          <span><b>{{ eventText(event)[0] }}</b><small>{{ eventText(event)[1] }}</small></span>
          <USwitch :model-value="custom.includes(event)" size="xl" @update:model-value="on => toggle(event, on)" />
        </label>
        <UButton v-if="examples" type="button" color="neutral" variant="ghost" size="sm" class="mono-btn notification-example" :disabled="!!sending"
          :aria-label="tl(`Send example: ${eventText(event)[0]}`)" @click="example(event)">{{ t('Send example') }}</UButton>
      </template>
    </div>
  </div>
</template>

<style scoped>
.notification-level { display:flex; flex-direction:column; gap:6px; min-width:0; }
.notification-example { min-height:44px; }
</style>
