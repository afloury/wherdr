<script setup lang="ts">
const props = defineProps<{ text: string }>()
// Workflow badges may contain a colon before the instruction to press a button.
const split = computed(() => {
  const press = props.text.search(/, (?:then )?press /)
  if (press >= 0) return press
  return Math.max(props.text.lastIndexOf(': '), props.text.lastIndexOf(', then '))
})
</script>

<template>
  <span class="turn-line" :title="text">
    <span>{{ split < 0 ? text : text.slice(0, split) }}</span>
    <span v-if="split >= 0" class="turn-action">{{ text.slice(split) }}</span>
  </span>
</template>

<style scoped>
.turn-line { display: flex; min-width: 0; max-width: 100%; white-space: nowrap; }
.turn-line > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.turn-action { flex: none; max-width: calc(100% - 3ch); }
</style>
