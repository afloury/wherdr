// A coordinator's first messages (its start prompt, the first-start workflow proposal,
// card notes): typed one after another once its session is ready, however long it takes
// to start (bounded by queueWatchMs), never dropped silently. Each outcome goes to the
// project's log; one not delivered stays on its record (undelivered) so that the
// coordinator row and Alfred say so, with Send again (resendFirst). One that may have
// arrived is looked for in its conversation first (checkFirst). Typed ones wait on
// the record (undelivered, queued) until each is sent, so that a wherdr restart during
// the watch delivers what is left (resumeFirst) instead of losing them.
// Coordinators start one after another: each start waits until the one before is up
// (its first message typed or failed), at most startGapMs, so that several Claude
// sessions starting at once (the v2 import card) do not slow each other past the bound.
import { HerdrError } from './herdr'
import { programRuns, type CoreTerminal } from '../../shared/coreInventory'
import { sendFirstMessage, type CoreAdminDeps } from './coreCreate'
import { asksTrust } from './coreScreen'
import { userWroteTo } from './pmFinish'
import type { PmStore } from './pmStore'
import { firstTurnKind, noteTurn } from './coordinatorTurn'
import { chatSince } from './chatSince'
import type { ChatItem } from '../../shared/types'

export type FirstDeps = CoreAdminDeps & { store: FirstStore, startGapMs?: number, dialogWatchMs?: number }
// queued: still being typed. user: the user's own among them. given: every message this terminal
// was given so far, confirmed or not: each may have its own line in the conversation.
// unsure: the first of `texts` may have arrived, in this conversation (its session).
export interface Undelivered { texts: string[], why: string, at: number, queued?: true, user?: true, given?: Given[], unsure?: string }
// at: when herdr-core was given it; none: wherdr stopped around that moment, so it is not known.
export interface Given { text: string, at?: number }
export type FirstStore = Pick<PmStore, 'coordinator' | 'coordinators' | 'saveCoordinator' | 'updateCoordinator' | 'logProject'>

const BY = 'wherdr'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const log = (deps: FirstDeps, key: string, text: string) => deps.store.logProject(key, { by: BY, text }).catch(() => {})

// The record of this conversation only: a later start replaced it otherwise.
const mark = (deps: FirstDeps, key: string, address: string, change: (was?: Undelivered) => Undelivered | undefined) =>
  deps.store.updateCoordinator(key, (c) => {
    if (c?.terminal !== address) return null
    const { undelivered: was, ...rest } = c, next = change(was)
    return was || next ? { ...rest, ...(next ? { undelivered: next } : {}) } : null
  })

// The conversation this terminal is in right now, never a guess; undefined: not known.
async function sessionOf(deps: FirstDeps, address: string) {
  const pane = deps.panes?.().find(p => p.coreAddress === address)
  const r = pane && await deps.readChat?.(pane, { exact: true }).catch(() => null)
  return r && r.available && !r.guessed && !r.stale && !r.reload ? r.session : undefined
}

// What a record's start would still type: queued, not given up.
export const queuedFirst = (texts: string[], user = false, at = Date.now()): Undelivered => ({ texts, why: 'not typed yet', at, queued: true, ...(user ? { user } : {}) })

const UNSURE = 'herdr-core did not confirm it was typed: check the conversation before sending it again'
const ENDED = 'its session ended before it was ready'
const WHY = { dialog: 'a dialog waits for an answer', installing: 'it is installing an update', skipped: 'not ready yet', unreachable: 'its machine does not answer' }
const statusOf = (t: { status?: string | { state?: string } | null }) => (typeof t.status === 'string' ? t.status : t.status?.state)

// up: called once with the first outcome (the session is up, or gone).
// inArgv: the messages went on its command line (a fresh Claude, Codex or omp): only watched
// until its session is up (idle or working), so that a start that never comes up says so.
// user: the user's own message or start is among them (pmFinish.ts).
// A terminal.get that fails (a timeout, the machine briefly unreachable) is retried.
// A question on its screen (core says blocked, or Claude's live trust box for the repository
// added with --add-dir, WHR-648) is the user's to answer: held past queueWatchMs while it
// waits, its log says so once, up to dialogWatchMs (WHR-659), then given up as any start.
// A screen that only looks like a dialog (a resumed conversation's text) holds nothing.
export async function deliverFirst(deps: FirstDeps, key: string, address: string, texts: string[], up: () => void = () => {}, inArgv = false, user = false): Promise<'sent' | 'failed'> {
  const limit = deps.queueWatchMs ?? 600_000
  const start = Date.now(), cap = start + (deps.dialogWatchMs ?? 30 * 60_000)
  let end = start + limit
  let i = 0, why = '', queued = false, toldDialog = false
  let given = (await deps.store.coordinator(key))?.undelivered?.given ?? []
  let session: string | undefined // the conversation the last message was given to
  while (inArgv || i < texts.length) {
    let r: keyof typeof WHY | 'sent' = 'unreachable'
    const t = await deps.call<CoreTerminal>('terminal.get', { terminal: address }, 3000).catch(() => undefined)
    if (t !== undefined) {
      // Ended, or herdr-core restarted and kept only a shell: nothing is typed into it.
      if (!programRuns(t)) { why = ENDED; break }
      if (inArgv) {
        const s = statusOf(t)
        if (s === 'idle' || s === 'working') break
        const screen = s === 'blocked' ? '' : String((await deps.call<{ text?: string }>('terminal.read', { terminal: address, lines: 40 }, 3000).catch(() => null))?.text || '')
        r = s === 'blocked' || asksTrust(screen) ? 'dialog' : 'skipped'
      } else {
        const before = given
        const seen: { held?: boolean, sentAt?: number, onSend: () => Promise<void> } = {
          // Kept on the record before it is typed: a wherdr restart must not forget it.
          onSend: async () => {
            session = await sessionOf(deps, address)
            given = [...before, { text: texts[i]! }]
            await mark(deps, key, address, was => was && { ...was, given })
          },
        }
        const sent = await sendFirstMessage(deps, address, texts[i]!, seen).catch(() => 'skipped' as const)
        if (sent === 'sent' || sent === 'uncertain') given = [...before, { text: texts[i]!, at: seen.sentAt }]
        if (sent === 'sent') {
          i++
          up()
          // Still queued: what is left to type (a restart delivers it).
          if (i < texts.length) await mark(deps, key, address, was => was?.queued ? { ...was, texts: texts.slice(i), given, unsure: undefined } : was)
          continue
        }
        // Maybe typed (core did not answer in time): never typed again here, left to Check delivery or Send again.
        if (sent === 'uncertain') { why = UNSURE; break }
        // Refused by herdr-core: it was not given.
        if (given !== before) {
          given = before
          await mark(deps, key, address, was => was && { ...was, given })
        }
        r = sent === 'dialog' && !seen.held ? 'skipped' : sent
      }
    }
    if (r === 'dialog') end = Math.max(end, Math.min(Date.now() + limit, cap))
    if (Date.now() >= end) { why = `it was not ready after ${Math.round((Date.now() - start) / 60_000)} min`; break }
    if (texts.length && (!queued || (r === 'dialog' && !toldDialog))) {
      const then = r === 'dialog' ? 'waits until it is answered' : inArgv ? 'given at its start, watched until its session is up' : 'typed once it is ready'
      await log(deps, key, `first message ${queued ? 'still queued' : 'queued'} (${WHY[r as keyof typeof WHY]}): ${then}`)
      queued = true
      toldDialog ||= r === 'dialog'
    }
    await sleep((deps.pollMs ?? 500) * 2)
  }
  up()
  if (user && (!why || why === UNSURE)) await userWroteTo(deps.store, address).catch(() => {})
  if (!why) {
    if (texts.length) await log(deps, key, `first message ${inArgv ? 'given at its start, its session is up' : 'sent'}${texts.length > 1 ? ` (${texts.length} messages)` : ''}`)
    await mark(deps, key, address, () => undefined)
    return 'sent'
  }
  if (!texts.length) return 'failed'
  await log(deps, key, `first message not delivered: ${why}`)
  // On a command line that started: the program may still take it (its dialog answered later, say).
  // Its conversation is not known yet, so it cannot be checked, but its line is no later send's.
  if (inArgv && why !== ENDED) given = [{ text: texts.join('\n\n'), at: start }]
  await mark(deps, key, address, (was) => {
    // Nothing typed this time: what an earlier send left unsure stays so.
    const unsure = why === UNSURE ? session : was?.unsure
    return { texts: inArgv ? texts : texts.slice(i), why, at: Date.now(), ...(user ? { user } : {}), ...(given.length ? { given } : {}), ...(unsure ? { unsure } : {}) }
  })
  return 'failed'
}

// Its conversation shows a line for each time it was given (`at`, in order): the same words, no
// earlier than that time. Fewer lines than times prove nothing, as a late line may be any of them.
function arrived(items: ChatItem[], text: string, at: number[]) {
  const lines = new Set<number>()
  for (const i of items) {
    const ts = Date.parse(i.ts ?? '')
    if (i.role === 'user' && ts >= at[0]! && i.text.trim() === text) lines.add(ts)
  }
  let n = 0
  for (const line of [...lines].sort((a, b) => a - b)) if (n < at.length && line >= at[n]!) n++
  return n === at.length
}

// Check delivery: looks for a first message that may have arrived in the conversation it was
// given to, and drops it from the record when found. Never types, queues or starts anything.
export async function checkFirst(deps: FirstDeps, key: string): Promise<{ confirmed: boolean }> {
  const rec = await deps.store.coordinator(key), was = rec?.undelivered
  if (!rec || !was?.unsure || was.queued) throw new HerdrError('not_found', 'No first message waits to be checked')
  const { unsure, ...rest } = was
  const text = was.texts[0]!.trim()
  const sends = (was.given ?? []).filter(g => g.text.trim() === text)
  const at = sends.flatMap(g => g.at ?? [])
  const pane = deps.panes().find(p => p.coreAddress && p.coreAddress === rec.terminal)
  // A send whose time is not known: no line can be told from an earlier one.
  if (!pane || !deps.readChat || !at.length || at.length < sends.length) return { confirmed: false }
  // A conversation that cannot be read, or another one (or maybe another) in its terminal, proves nothing.
  const items = await chatSince(async (o) => {
    const r = await deps.readChat!(pane, { ...o, exact: true })
    return r.session === unsure && !r.guessed ? r : { available: false }
  }, at[0]!).catch(() => null)
  if (!items || !arrived(items, text, at)) return { confirmed: false }
  const texts = was.texts.slice(1)
  // Sent again, or started anew, while it was read: that record is another message's.
  const done = await deps.store.updateCoordinator(key, (c) => {
    if (c.terminal !== rec.terminal || c.undelivered?.at !== was.at || c.undelivered.queued) return null
    const { undelivered: _found, ...kept } = c
    return { ...kept, ...(texts.length ? { undelivered: { ...rest, texts, why: 'not typed yet' } } : {}) }
  })
  if (!done) throw new HerdrError('not_found', 'No first message waits to be checked')
  await log(deps, key, 'first message found in its conversation')
  return { confirmed: true }
}

// One start at a time: resolves once the start before is up (or after startGapMs);
// the caller calls the returned function once its own session is up.
let previous: Promise<void> = Promise.resolve()
export async function startTurn(deps: Pick<FirstDeps, 'startGapMs'>): Promise<() => void> {
  const before = previous
  let done!: () => void
  previous = new Promise<void>(r => (done = r))
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([before, new Promise<void>(r => (timer = setTimeout(r, deps.startGapMs ?? 20_000)))])
  clearTimeout(timer)
  return done
}

// Send again: the messages not delivered, queued again to its running conversation; its
// session ended (or never came up): `restart` starts a new one, which takes them
// (startCoordinator replays a record's undelivered messages at any start).
export async function resendFirst(deps: FirstDeps, key: string, restart: () => Promise<unknown>) {
  const rec = await deps.store.coordinator(key)
  if (!rec?.undelivered || rec.undelivered.queued) throw new HerdrError('not_found', 'No first message waits to be sent again')
  const t = !rec.terminal ? null : await deps.call<CoreTerminal>('terminal.get', { terminal: rec.terminal }, 3000).catch(() => null)
  // Claimed on the record as it is now: of two at once, or one behind a start, the later sends nothing.
  let undelivered: Undelivered | undefined
  await deps.store.updateCoordinator(key, (c) => {
    if (!c?.undelivered || c.terminal !== rec.terminal || c.undelivered.at !== rec.undelivered!.at || c.undelivered.queued) return null
    undelivered = c.undelivered
    return { ...c, undelivered: { ...undelivered, ...queuedFirst(undelivered.texts, undelivered.user) } }
  })
  if (!undelivered) throw new HerdrError('not_found', 'No first message waits to be sent again')
  const claimed = undelivered
  if (!rec.terminal || !programRuns(t)) {
    try { await restart() } finally {
      // No new session: it waits for Send again as before.
      await deps.store.updateCoordinator(key, c => c?.terminal === rec.terminal && c.undelivered?.queued ? { ...c, undelivered: claimed } : null)
    }
    return { restarted: true, queued: claimed.texts.length }
  }
  // Sent again as at a start (startCoordinatorHeld): its first reply's workflow proposal follows the user's turn.
  await noteTurn(deps.store, key, firstTurnKind(claimed.texts), claimed.texts.join('\n\n'))
  void deliverFirst(deps, key, rec.terminal, claimed.texts, undefined, false, claimed.user)
  return { queued: claimed.texts.length }
}

// After a wherdr restart: first messages still queued are typed into their running
// conversation; its session gone, they are given up (logged, kept for Send again).
export async function resumeFirst(deps: CoreAdminDeps & { store: FirstStore }) {
  for (const rec of await deps.store.coordinators()) {
    const q = rec.undelivered
    if (!q?.queued) continue
    // A lookup that fails (a timeout, its machine briefly unreachable) is no ended session:
    // deliverFirst retries it within its bound, and records the outcome.
    const t = !rec.terminal ? null : await deps.call<CoreTerminal>('terminal.get', { terminal: rec.terminal }, 3000).catch(() => undefined)
    if (rec.terminal && (t === undefined || programRuns(t))) { void deliverFirst(deps, rec.project, rec.terminal, q.texts, undefined, false, q.user).catch(() => {}); continue }
    const why = 'its session ended while wherdr restarted'
    await log(deps, rec.project, `first message given up: ${why}`)
    await deps.store.saveCoordinator({ ...rec, undelivered: { ...q, queued: undefined, why, at: Date.now() } })
  }
}
