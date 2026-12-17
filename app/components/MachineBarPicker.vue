<script setup lang="ts">
// The machine tabs as one compact picker (Settings › Machine tabs › Picker):
// the current tab and its count; a tap lists All, the groups and the
// machines with their counts (a sheet on the phone, a dropdown on a computer).
import type { MenuItem } from '~/composables/useUi'

const props = defineProps<{ entries: { id: string, label: string, n: number, status: string | null, group: boolean }[], pick: string | null }>()
const emit = defineEmits<{ pick: [id: string] }>()
const current = computed(() => props.entries.find(b => b.id === props.pick) ?? props.entries[0])
const title = () => tl('Machines shown')
// Sheet: one row per choice (group icon, name, count, ✓ on the current one);
// dropdown: the count as its description.
const items = computed<MenuItem[]>(() => props.entries.map(b => ({
  kind: 'option',
  label: b.label,
  count: b.n,
  on: b.id === current.value?.id,
  desc: tl(b.n === 1 ? '1 agent' : `${b.n} agents`),
  icon: sheetMenus.value ? (b.group ? 'i-lucide-group' : undefined) : b.id === current.value?.id ? 'i-lucide-check' : b.group ? 'i-lucide-group' : b.status ? 'i-lucide-server' : 'i-lucide-layers',
  run: () => emit('pick', b.id),
})))
// On the phone the sheet opens instead (a disabled trigger would not take the tap).
const dropped = ref(false)
function open() {
  if (sheetMenus.value) openMenu(items.value, title())
}
</script>

<template>
  <div class="machine-bar-picker">
    <UDropdownMenu :open="!sheetMenus && dropped" :items="sheetMenus ? [] : toDropdown(items)" :content="{ align: 'start' }" :ui="{ content: 'hw-dropdown' }" @update:open="v => dropped = v">
      <button type="button" class="machine-bar-picker-button" :class="current?.status" :aria-label="`${title()}: ${current?.label}`" aria-haspopup="menu" @click="open">
        <UIcon v-if="current?.group" name="i-lucide-group" class="machine-bar-group" aria-hidden="true" />
        <i v-if="current?.status" class="machine-bar-state" aria-hidden="true" />
        <span class="machine-bar-label">{{ current?.label }}</span>
        <b class="machine-bar-count">{{ current?.n }}</b>
        <UIcon name="i-lucide-chevron-down" class="machine-bar-picker-chevron" aria-hidden="true" />
      </button>
    </UDropdownMenu>
  </div>
</template>
