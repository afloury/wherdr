// Whole cards, archived ones too. Keep the last answer visible on refresh,
// but read only tasks currently displayed.
import type { Card } from '#shared/pm/board'

const known = shallowReactive(new Map<string, Card | null>())
type Reader = 'chat' | 'sheet' | 'shots'
type Active = Record<Reader, number> & { timer?: ReturnType<typeof setInterval>, pending?: { tick: number } }
const active = new Map<string, Active>()

// Polls share a pending read. An action invalidates its answer and calls for
// one fresh read when it finishes, however many readers saw the change.
export async function readCard(id: string) {
  const entry = active.get(id)
  if (!entry || entry.pending) return
  const request = { tick: taskSheetTick.value }
  entry.pending = request
  const card = await api<{ card: Card | null }>(`/api/pm/archived?id=${encodeURIComponent(id)}`)
    .then(r => r.card, () => known.get(id) ?? null)
  if (active.get(id) !== entry || entry.pending !== request) return
  entry.pending = undefined
  if (request.tick === taskSheetTick.value) known.set(id, card)
  else readCard(id)
}
export const cardRead = (id: string) => known.has(id)
// An archived row picked while an older read is pending wins.
export function keepArchivedCard(c: Card) {
  const entry = active.get(c.id)
  if (entry) entry.pending = undefined
  known.set(c.id, c)
}
// What a task's sheet shows while its whole card is read, so it opens at once: the summary's title, id
// and badge when the board's summary has it, else its id alone. None once read (an unknown task).
type Head = Pick<Card, 'id' | 'shown' | 'project' | 'title' | 'color' | 'column' | 'phase' | 'holder' | 'tags' | 'links'>
export function cardHead(id: string, cards: Head[] | undefined, stored = id): Card | null {
  if (known.has(id)) return null
  const c: Head = cards?.find(x => x.id === stored || x.shown === id) ?? { id: stored, shown: id, project: '', title: '', column: '', phase: 'todo', holder: 'none', tags: [], links: [] }
  return { id: c.id, shown: c.shown, project: c.project, title: c.title, color: c.color, column: c.column, phase: c.phase, holder: c.holder, tags: c.tags, links: c.links, description: '', log: [], plan: [] }
}

// Chat rows share a poll per id. While its sheet is open, the sheet polls it.
export function useArchivedCard(id: () => string | null, reader: Reader) {
  watch(id, (v, _, cleanup) => {
    if (!v) return
    let entry = active.get(v)
    if (!entry) {
      entry = { chat: 0, sheet: 0, shots: 0 }
      active.set(v, entry)
      readCard(v)
    } else if (reader !== 'chat') readCard(v) // opening shows the card as it is now, not what another reader holds
    entry[reader]++
    if (reader === 'chat' && entry.chat === 1) {
      entry.timer = setInterval(() => { if (!document.hidden && !entry.sheet) readCard(v) }, 15_000)
    }
    cleanup(() => {
      entry[reader]--
      if (reader === 'chat' && !entry.chat) clearInterval(entry.timer)
      if (!entry.chat && !entry.sheet && !entry.shots) active.delete(v)
    })
  }, { immediate: true })
  watch(taskSheetTick, () => { const v = id(); if (v) readCard(v) })
  return computed(() => { const v = id(); return v ? known.get(v) ?? null : null })
}
