<script setup lang="ts">
// Live preview of the typewriter (Settings): sample reply
// revealed by ChatMarkdown, as in the conversation. Replayed on each
// change of speed or cipher text, and by the ↻ button.
import type { ChatItem } from '#shared/types'
import { ompTotalMs, ompWall } from '~/utils/ompTool'
import { previewStart, typingSample } from '~/utils/typingPreview'

const tools = [
  { role: 'tool', text: '', ts: '2000-01-01T00:00:00Z', omp: { title: t('Read'), target: 'src/cache.ts:1-40', ms: 120 } },
  { role: 'tool', text: '', ts: '2000-01-01T00:00:01Z', omp: { title: t('Grep'), target: 'invalidate', matches: 4, files: 2, ms: 340 } },
  { role: 'tool', text: '', ts: '2000-01-01T00:00:02Z', omp: { title: t('Edit'), target: 'src/cache.ts', added: 3, removed: 1, ms: 80 } },
] satisfies ChatItem[]

const html = md(typingSample(language))
const typing = ref<number | null>(null)
const box = ref<HTMLElement | null>(null)
// Final height reserved (measured before the first reveal, full text):
// the card does not grow while writing.
const height = ref('')
const replay = () => { typing.value = previewStart(typingSpeed.value, Date.now()) }
onMounted(() => {
  if (box.value) height.value = `${box.value.offsetHeight}px`
  replay()
})
watch([typingSpeed, encryptedActive], replay)
</script>

<template>
  <figure class="typing-preview">
    <figcaption>
      <span>{{ t('Preview') }}</span>
      <UTooltip :text="t('Replay')">
        <button type="button" class="typing-replay" :aria-label="t('Replay')" :disabled="!typewriterActive" @click="replay">
          <UIcon name="i-lucide-rotate-ccw" />
        </button>
      </UTooltip>
    </figcaption>
    <div v-if="conversationToolActions === 'full'" class="tools omp-console">
      <div class="omp-console-head">
        <span class="omp-console-title">omp</span>
        <span>{{ tools.length }} {{ t('actions') }}</span>
        <span class="omp-console-total">Σ {{ ompWall(ompTotalMs(tools)) }}</span>
      </div>
      <OmpTool v-for="tool in tools" :key="tool.ts" :tool="tool" />
    </div>
    <div v-else-if="conversationToolActions === 'compact'" class="tools">
      <CompactTool v-for="tool in tools" :key="tool.ts" :label="tool.omp.title" :summary="tool.omp.target" />
    </div>
    <div ref="box" class="typing-sample md" :style="{ minHeight: height }">
      <ChatMarkdown :html="html" :typing="typing" @done="typing = null" />
    </div>
  </figure>
</template>
