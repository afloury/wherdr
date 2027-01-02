<script setup lang="ts">
import { useMediaQuery } from '@vueuse/core'
import { jumpMyMessages, pinMyMessage, myMessageRail } from '~/composables/useFindMyMessages'
import { PHONE_QUERY } from '~/utils/layoutMode'
import { jumpNeighbours, messageAt, pinnedMessage, type MessageMark as Message, type MessagePosition } from '~/utils/messageJump'
import { railWeights } from '~/utils/messageRail'

const props = defineProps<{
  messages: Message[]
  box: HTMLElement
  list: HTMLElement
  more: boolean
  hidden: number
  olderCount: number
  busy: boolean
  loadOlder: () => Promise<boolean>
  reveal: (index: number) => Promise<void>
}>()
const emit = defineEmits<{ jump: [] }>()
const controls = ref<{ close: () => void }>()
const phone = useMediaQuery(PHONE_QUERY)
const listOpen = ref(false)
const desktopRail = computed(() => myMessageRail.value && !phone.value)
const trackMark = computed(() => desktopRail.value || (myMessageRail.value && listOpen.value))
const needsPositions = computed(() => jumpMyMessages.value || pinMyMessage.value || trackMark.value)
const marks = computed(() => myMessageRail.value ? props.messages : [])
const gaps = shallowRef<number[]>([])
const pinned = shallowRef<Message | null>(null)
const activeKey = ref<string | null>(null)
const canPrev = ref(false), canNext = ref(false)
let rows: MessagePosition[] = []
const byKey = computed(() => {
  const indices = new Map<string, number>()
  props.messages.forEach((m, i) => indices.set(m.key, i))
  return indices
})
let selected: string | null = null
let pending = 0
let prev = -1, next = 0

function update() {
  if (!rows.length) {
    pinned.value = activeKey.value = null
    prev = -1
    canPrev.value = props.more
    canNext.value = false
    return
  }
  if (!needsPositions.value) return
  const box = props.box, top = box.scrollTop
  if (pinMyMessage.value) pinned.value = props.messages[pinnedMessage(rows, top)] ?? null
  const cursor = selected === null ? -1 : byKey.value.get(selected) ?? -1
  if (trackMark.value) activeKey.value = props.messages[cursor >= 0 ? cursor : messageAt(rows, top + 1)]?.key ?? null
  if (jumpMyMessages.value) {
    const height = box.clientHeight
    const atBottom = box.scrollHeight - height - top < 4
    ;({ prev, next } = jumpNeighbours(rows, top, height, cursor, atBottom))
    canPrev.value = prev >= 0 || props.more
    canNext.value = next < rows.length
  }
}

// A not-yet-rendered message precedes the viewport. Keep it in the list and
// reveal only as far as the requested target, just like restoring a place.
function measure() {
  const { box, messages, list } = props
  if (!pinMyMessage.value) pinned.value = null
  if (!messages.length || !needsPositions.value) {
    rows.length = 0
    update()
    return
  }
  const origin = box.getBoundingClientRect().top - box.scrollTop
  rows = messages.map(m => ({
    top: -Infinity, bottom: -Infinity, end: m.endIndex < props.hidden ? -Infinity : Infinity,
  }))
  // An intervening turn can itself be in the undrawn prefix. Never extend
  // that old question to another, later boundary in the rendered rows.
  const preceding = pinMyMessage.value && props.hidden
    ? messages.findLastIndex(m => m.index < props.hidden) : -1
  let last = rows[preceding]
  if (last?.end === -Infinity) last = undefined
  const selector = pinMyMessage.value
    ? '.msg-user-wrap, .wake, .wake-run, .wake-quiet, .msg-notice[data-hit-key], .msg-notice.scheduled, .msg-who[data-own], .omp-run, .msg-cmd, .msg-system[data-cmd]'
    : '.msg-user-wrap[data-hit-key]'
  for (const node of list.querySelectorAll<HTMLElement>(selector)) {
    if (node.hasAttribute('data-tucked')) continue
    const i = byKey.value.get(node.dataset.hitKey ?? '')
    if (i === undefined && (!pinMyMessage.value || !last)) continue
    const rect = node.getBoundingClientRect()
    if (i !== undefined) {
      last = rows[i]!
      last.top = rect.top - origin
      last.bottom = rect.bottom - origin
    } else if (last) {
      last.end = rect.top - origin
      last = undefined
    }
  }
  if (desktopRail.value) gaps.value = railWeights(messages, rows, props.hidden, box.scrollHeight)
  update()
}
// A prepend renumbers equal role/timestamp keys (including missing times).
// The selected question keeps its distance from the end, not its DOM node.
watch([() => props.olderCount, () => props.messages, () => props.hidden, jumpMyMessages, pinMyMessage, desktopRail, needsPositions],
  ([count, messages], [before, old]) => {
    if (count > before && selected !== null) {
      const index = old.findIndex(m => m.key === selected)
      selected = index < 0 ? null : messages.at(index - old.length)?.key ?? null
      if (flash) {
        flash.classList.remove('my-flash')
        flash = selected === null ? null : bubble(selected)
        flash?.classList.add('my-flash')
      }
    }
    measure()
  }, { flush: 'post' })
watch([() => props.more, trackMark], update, { flush: 'post' })
onMounted(measure)
function cancel() {
  pending++
  selected = null
  clearFlash()
  controls.value?.close()
  update()
}
let flash: HTMLElement | null = null
let timer: ReturnType<typeof setTimeout> | undefined
function clearFlash() {
  clearTimeout(timer)
  flash?.classList.remove('my-flash')
  flash = null
}
onBeforeUnmount(() => { pending++; clearFlash() })

function bubble(key: string) {
  return props.list.querySelector<HTMLElement>(`.msg-user-wrap[data-hit-key="${CSS.escape(key)}"]`)
}
async function jump(key: string) {
  const request = ++pending
  controls.value?.close()
  const i = byKey.value.get(key)
  if (i === undefined) return
  await props.reveal(props.messages[i]!.index)
  if (request !== pending) return
  const target = bubble(key)
  if (!target) return
  emit('jump')
  selected = key
  clearFlash()
  flash = target
  target.classList.add('my-flash')
  timer = setTimeout(clearFlash, 1400)
  const box = props.box
  box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top
  update()
}
async function previous() {
  if (prev >= 0) return jump(props.messages[prev]!.key)
  const request = ++pending
  const count = props.messages.length
  while (props.more && !props.busy) {
    if (!await props.loadOlder() || request !== pending) return
    // Timestamp-less messages can be renumbered when a page is prepended.
    const target = props.messages.length - count - 1
    if (target >= 0) return jump(props.messages[target]!.key)
  }
}
defineExpose({ measure, update, cancel })
</script>

<template>
  <MyMessageNav ref="controls" :phone="phone" :arrows="jumpMyMessages" :pin="pinMyMessage" @list-open="listOpen = $event"
    :marks="marks" :gaps="gaps" :pinned="pinned" :active-key="activeKey"
    :can-prev="canPrev && !busy" :can-next="canNext" @prev="previous" @next="jump(messages[next]!.key)" @jump="jump" />
</template>
