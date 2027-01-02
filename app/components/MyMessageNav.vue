<script setup lang="ts">
import type { MessageMark as Message } from '~/utils/messageJump'
const props = defineProps<{
  phone: boolean
  arrows: boolean
  pin: boolean
  marks: readonly Message[]
  gaps: readonly number[]
  pinned: Message | null
  activeKey: string | null
  canPrev: boolean
  canNext: boolean
}>()
const emit = defineEmits<{ prev: [], next: [], jump: [key: string], listOpen: [open: boolean] }>()
const open = ref(false)
function close() { open.value = false }
defineExpose({ close })
useSheetBack(() => open.value, close)
watch(() => props.phone && props.marks.length > 0, close)
watch(open, value => emit('listOpen', value))
function jump(key: string) {
  close()
  emit('jump', key)
}

// Memoize the lists independently of scroll position. Scrolling only
// touches the old and new buttons, even when the rail has thousands of entries.
const buttons = new Map<string, Element>()
function register(key: string, el: unknown) {
  if (!(el instanceof Element)) {
    buttons.delete(key)
    return
  }
  buttons.set(key, el)
  if (key === props.activeKey) el.setAttribute('aria-current', 'location')
}
watch(() => props.activeKey, (key, old) => {
  if (old !== null) buttons.get(old)?.removeAttribute('aria-current')
  if (key !== null) buttons.get(key)?.setAttribute('aria-current', 'location')
})
// Scroll only the rail, never the surrounding chat or the page.
watchPostEffect(() => {
  const key = props.activeKey
  if (props.phone || !props.marks.length || key === null) return
  // Flex spacing changes when a reply grows, even at the same position.
  void props.gaps
  const mark = buttons.get(key)
  const rail = mark?.parentElement
  if (!(mark instanceof HTMLElement) || !rail) return
  const top = mark.offsetTop
  if (top < rail.scrollTop) rail.scrollTop = top
  else if (top + mark.offsetHeight > rail.scrollTop + rail.clientHeight) rail.scrollTop = top + mark.offsetHeight - rail.clientHeight
})
function label(message: Message) {
  return tl(`You${message.time ? ` ${message.time}` : ''}: ${message.preview}`)
}
</script>

<template>
  <div class="my-messages" :class="{ phone, 'has-arrows': arrows, 'has-pin': pin, 'has-rail': marks.length > 0 }">
    <button v-if="pinned" type="button" class="my-pinned" :aria-label="label(pinned)" @click="jump(pinned.key)">
      <span class="my-time">{{ t('You') }} {{ pinned.time }}</span>
      <span class="my-preview">{{ pinned.preview }}</span>
      <UIcon name="i-lucide-arrow-up" />
    </button>
    <div v-if="arrows || (phone && marks.length)" class="my-jumps">
      <UPopover v-if="phone && marks.length" v-model:open="open" :content="{ side: 'bottom', align: 'end', sideOffset: 4 }" :ui="{ content: 'my-popover' }">
        <button type="button" class="my-bookmark" :aria-label="tl(`My messages: ${marks.length}`)" :class="{ many: marks.length > 99 }">
          <UIcon name="i-lucide-bookmark" />{{ marks.length }}
        </button>
        <template #content>
          <nav v-memo="[marks]" class="my-list" :aria-label="t('My messages')">
            <button v-for="mark in marks" :key="mark.key" :ref="el => register(mark.key, el)" type="button" @click="jump(mark.key)">
              <span v-if="mark.time" class="my-time">{{ mark.time }}</span>
              <span class="my-preview">{{ mark.preview }}</span>
            </button>
          </nav>
        </template>
      </UPopover>
      <button v-if="arrows" type="button" class="my-prev" :disabled="!canPrev" :aria-label="t('Previous message of mine')" @click="emit('prev')">
        <UIcon name="i-lucide-arrow-up" />
      </button>
      <button v-if="arrows" type="button" class="my-next" :disabled="!canNext" :aria-label="t('Next message of mine')" @click="emit('next')">
        <UIcon name="i-lucide-arrow-down" />
      </button>
    </div>
    <nav v-if="!phone && marks.length" v-memo="[marks, gaps]" class="my-rail" :aria-label="t('My messages')">
      <template v-for="(mark, i) in marks" :key="mark.key">
        <i aria-hidden="true" :style="{ flexGrow: gaps[i] }" />
        <button :ref="el => register(mark.key, el)" type="button" class="my-mark" :aria-label="label(mark)" :title="label(mark)" @click="jump(mark.key)" />
      </template>
      <i aria-hidden="true" :style="{ flexGrow: gaps[marks.length] }" />
    </nav>
  </div>
</template>
