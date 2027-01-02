<script setup lang="ts">
defineProps<{ label: string, summary: string, failed?: boolean }>()
</script>

<template>
  <div class="tool-row compact-tool" :class="{ err: failed }">
    <b :title="label"><template v-if="failed">{{ t('Error') }} · </template>{{ label }}</b>
    <span :title="summary">{{ summary }}</span>
  </div>
</template>

<style scoped>
.compact-tool b { max-width: 50%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
