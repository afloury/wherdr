<script setup lang="ts">
// The chips under an active coordinator row (#1174, coordinatorChips.ts): one
// line, what does not fit behind '+n', which unfolds the rest onto more lines
// (Less folds them back). A tap opens the task's sheet (an agent with no task
// known: its conversation); hover or a long press gives its full title.
import { chipsThatFit, type WorkChip } from '~/utils/coordinatorChips'

const props = defineProps<{ chips: WorkChip[], sel?: boolean }>()
const GAP = 4
const box = ref<HTMLElement | null>(null)
const open = ref(false)
// How many show folded; all of them until measured.
const fit = ref(Infinity)
const shown = computed(() => (open.value ? props.chips : props.chips.slice(0, fit.value)))
const more = computed(() => props.chips.length - shown.value.length)

// Widths are read with every chip on the line, then kept while the chips stay the same.
let widths: number[] = [], moreWidth = 0
async function measure() {
  if (open.value || !box.value) return
  fit.value = Infinity
  await nextTick()
  if (!box.value) return
  widths = [...box.value.querySelectorAll<HTMLElement>('.wchip')].map(e => e.offsetWidth)
  moreWidth = box.value.querySelector<HTMLElement>('.wmore')?.offsetWidth ?? 0
  if (!widths.some(w => !w)) refit()
}
function refit() {
  if (!box.value || open.value) return
  // Measured before it was laid out (a hidden list): measured again now.
  if (!widths.length || widths.some(w => !w)) { void measure(); return }
  const s = getComputedStyle(box.value)
  const room = box.value.clientWidth - (parseFloat(s.paddingLeft) || 0) - (parseFloat(s.paddingRight) || 0)
  fit.value = chipsThatFit(widths, room, GAP, moreWidth + GAP)
}
const sig = computed(() => props.chips.map(c => `${c.key}|${c.shown}|${c.step}|${c.machine}|${c.waiting}`).join(','))
watch(sig, () => void measure())
watch(open, o => { if (!o) void measure() })
let ro: ResizeObserver | undefined
onMounted(() => {
  void measure()
  if (typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(refit); if (box.value) ro.observe(box.value) }
})
onBeforeUnmount(() => ro?.disconnect())

const tipOf = (c: WorkChip) => [c.shown, c.title, [c.step, c.where && tl(`on ${c.where}`)].filter(Boolean).join(' ')].filter(Boolean).join(' · ')
// A long press on a touch screen: the full title under the chips, until the next tap.
const tip = ref('')
let timer: ReturnType<typeof setTimeout> | undefined, pressed = false
function press(c: WorkChip, e: PointerEvent) {
  pressed = false
  clearTimeout(timer)
  if (e.pointerType !== 'touch') return
  timer = setTimeout(() => { pressed = true; tip.value = tipOf(c) }, 500)
}
const release = () => clearTimeout(timer)
function go(c: WorkChip) {
  if (pressed) { pressed = false; return }
  tip.value = ''
  if (c.task) openTaskSheet(c.task)
  else void navigateTo(panePath(c.pane))
}
</script>

<template>
  <div class="wchips-host" :class="{ sel }" @pointerdown.stop>
  <div ref="box" class="wchips" :class="{ open, fold: !open && more > 0 }" data-testid="coordinator-chips">
    <button
      v-for="c in shown" :key="c.key" type="button" class="wchip" :class="{ waiting: c.waiting }" :title="tipOf(c)" :aria-label="`${tipOf(c)}: ${c.waiting ? tl('waiting for you') : tl('working')}`"
      data-testid="coordinator-chip" @pointerdown="press(c, $event)" @pointerup="release" @pointercancel="release" @contextmenu.prevent @click="go(c)"
    >
      <i /><b>{{ c.shown }}</b><template v-if="c.step"><span class="sep">·</span>{{ c.step }}</template><template v-if="c.machine"><span class="sep">·</span>{{ c.machine }}</template>
    </button>
    <button
      v-if="more || open || fit === Infinity" type="button" class="wmore" :class="{ probe: !open && !more }" :aria-expanded="open"
      :aria-label="open ? tl('Show fewer tasks') : tl(`Show ${more} more tasks`)" data-testid="coordinator-chips-more" @click="open = !open"
    >{{ open ? tl('Less') : `+${more || 99}` }}</button>
  </div>
  <!-- Its own line under the chips, never clipped by the folded one. -->
  <p v-if="tip" class="wtip" data-testid="coordinator-chip-tip" @click="tip = ''">{{ tip }}</p>
  </div>
</template>

<style scoped>
/* Under the row's name, in its box: one line, never a sideways scroll (its width is the box's, never its chips'). */
.wchips-host { background: var(--bg-2); }
.wchips-host.sel { background: color-mix(in srgb, var(--accent) 9%, var(--bg-2)); }
.wchips { display: flex; flex-wrap: nowrap; align-items: center; gap: 4px; min-width: 0; overflow: hidden; contain: inline-size; padding: 0 10px 6px 30px; }
.wchips.open { flex-wrap: wrap; }
.wchip, .wmore { position: relative; display: flex; flex: none; align-items: center; gap: 5px; height: 20px; padding: 0 6px; border: 1px solid var(--line); background: var(--bg); color: var(--muted); font: 500 10px/1 var(--mono); white-space: nowrap; cursor: pointer; -webkit-touch-callout: none; user-select: none; }
/* Folded behind +n: a chip too wide for what is left shrinks (clipped, its title on hover)
   so +n always stays on the line; not while measured. */
.wchips.fold .wchip { flex: 0 1 auto; min-width: 0; overflow: hidden; }
.wchip b { color: var(--text-2); font-weight: 600; }
.wchip .sep { color: var(--dim); }
/* The agent cards' state square: working pulses violet, waiting for you is amber. */
.wchip i { flex: none; width: 6px; height: 6px; background: var(--working); animation: pulse 1.3s ease-in-out infinite; }
.wchip.waiting i { background: var(--blocked); animation: none; }
.wchip.waiting { border-color: color-mix(in srgb, var(--blocked) 45%, var(--line)); }
/* The hit area: 44 px tall on touch, without changing the line. */
.wchip::after, .wmore::after { content: ''; position: absolute; inset: -4px -2px; }
@media (pointer: coarse) { .wchip::after, .wmore::after { inset: -12px -2px; } }
@media (hover: hover) { .wchip:hover, .wmore:hover { border-color: var(--line-strong); color: var(--text); } }
.wchip:focus-visible, .wmore:focus-visible { outline: 1px solid var(--accent); outline-offset: 1px; }
/* Measured, not seen. */
.wmore.probe { visibility: hidden; position: absolute; }
.wtip { margin: 0; padding: 0 10px 6px 30px; color: var(--text-2); font: 12px/1.4 var(--mono); overflow-wrap: anywhere; }
@media (prefers-reduced-motion: reduce) { .wchip i { animation: none; } }
</style>
