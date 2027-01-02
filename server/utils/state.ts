// Agent state on herdr-core: core's documents read into a HerdrState, enriched
// (on-screen questions, previews) and broadcast on every change. One
// events.subscribe connection drives the polls (see startCoreEvents).
import fs from 'node:fs'
import path from 'node:path'
import type { ChatItem, HerdrState, Pane } from '../../shared/types'
import { coordinatorTarget, type NotificationEvent } from '../../shared/notificationRules'
import { readCoreState, staleCoreDocs, useCoreSession } from './readCoreState'
import { CoreSession } from './coreSession'
import { type CoreAlertKind, createCoreAlerts } from './coreAlerts'
import { notificationAllowed } from './notificationRules'
import { DATA_DIR, HOME, NOTIFY_SETTLE_MS, POLL_MS, log } from './env'
import { sleep } from './herdr'
import { deliveredMemory } from './delivered'
import { ownSends } from './agentMessages'
import { takeBackInterrupted } from './interruptRestore'
import { uploadNames } from '../../shared/queuedMatch'
import { startingState } from '../../shared/stateReady'
import { createStateFrames } from '../../shared/stateFrames'
import { type TranscriptPane } from './transcripts'
import { type CoreTranscripts, createCoreTranscripts } from './coreTranscripts'
import { coreCall, CoreError } from './core'
import { promptAsks } from './alertsOver'
import { createCodexDaemonHistory } from './codexDaemon'
import { createCodexDaemonRpc } from './codexDaemonRpc'
import { createCorePreviews } from './corePreview'
import { paneTag } from '../../shared/alertAbout'
import { lostToRestart, REQUEST_LABEL, seenTurn, TEST_LABEL, type CoreTerminal } from '../../shared/coreInventory'
import { SPACE_LABEL, TAB_LABEL, WHERDR_TAB_LABEL } from '../../shared/coreLayout'
import { LABEL } from '../../shared/pm/run'
import { agentNotificationTitle, pushSend } from './push'
import { machineOfPane } from './machines'
import { createCodexStatus, dirWritable } from './codexStatus'
import { runLocal, setCodexKnownWeek } from './quotas'
import { pmStore } from './pmStore'
import { asksNotTold, finishOf, holdFinish, taskFinishOver, userWroteTo, type Finish } from './pmFinish'
import { projectCoordinatorName } from '../../shared/pm/project'
import { HeldCancelledError, createHeld, heldFile, readyForHeld } from './coreHeld'
import { writeFileAtomic } from './atomicWrite'
import { resumeAtReset } from './resumeAtReset'
import { coreInputDeps, coreSend, isSending } from './coreInput'
import { onSubmittingChange } from './submitting'
import { createPaneModels } from './paneModels'

const hcCall = <T>(method: string, params: object, timeout: number) => coreCall<T>(process.env.HC_SOCKET || '', method, params, timeout)

// Transcripts: the agent's process and start come from core, a remote
// machine's disk through its exec.
let coreTr: CoreTranscripts | null = null
function coreTranscriptsOf(): CoreTranscripts {
  return coreTr ||= createCoreTranscripts({
    call: hcCall, pane: findPane, localHome: HOME,
    codexHistory: createCodexDaemonHistory({ rpc: createCodexDaemonRpc(process.env.CODEX_HOME || path.join(HOME, '.codex')) }),
  })
}
let coreSubtitles: ReturnType<typeof createCorePreviews> | null = null
const corePreviews = () => coreSubtitles ||= createCorePreviews({
  reply: p => coreTranscriptsOf().latestReply(p),
  read: async address => (await hcCall<{ text?: string }>('terminal.read', { terminal: address }, 4000)).text || '',
  viewed: isViewed,
  wake: () => scheduleCorePoll(),
})
export const transcripts = {
  chat: (p: TranscriptPane, o: Parameters<CoreTranscripts['chat']>[1] = {}) => coreTranscriptsOf().chat(p, o),
  preview: (p: TranscriptPane) => coreTranscriptsOf().preview(p),
  image: (p: TranscriptPane, file: string | null, ref: string | null, i: number) => coreTranscriptsOf().image(p, file, ref, i),
  model: (p: TranscriptPane) => coreTranscriptsOf().model(p),
  locate: (p: TranscriptPane) => coreTranscriptsOf().locate(p),
  ompSession: (p: TranscriptPane) => coreTranscriptsOf().ompSession(p),
  jobs: (p: TranscriptPane) => coreTranscriptsOf().jobs(p),
  openJobs: (p: TranscriptPane, since: number) => coreTranscriptsOf().openJobs(p, since),
  pendingTool: (p: TranscriptPane) => coreTranscriptsOf().pendingTool(p),
  pendingAsk: (p: TranscriptPane) => coreTranscriptsOf().pendingAsk(p),
  pendingClaudeQuestions: (p: TranscriptPane) => coreTranscriptsOf().pendingClaudeQuestions(p),
  search: (p: TranscriptPane, query: string, deadline: number) => coreTranscriptsOf().search(p, query, deadline),
  forget: (id: string) => coreTranscriptsOf().forget(id),
}

// ---------------------------------------------------------------- clients
// What each device is looking at (no notification for the agent shown on screen),
// its kind and when the user last used it (`ui open` goes to that one).
// `visible`: on screen, focused and recently used (the notification lease).
// `shown`: only on screen, which is what the screen poll's pace follows.
export interface EventClient { send: (data: string) => void, pane: string | null, visible: boolean, shown?: boolean, device?: 'phone' | 'computer', activeAt?: number }
export const eventClients = new Map<string, EventClient>()

let state: HerdrState = startingState()
// The whole state for a client that connects, then only what changed (shared/stateFrames.ts).
const frames = createStateFrames(state)
export const getStateJson = () => frames.full()
export const getState = () => state
export const findPane = (id: string | null | undefined) => state.panes.find(p => p.id === id)

function broadcastState(frame: string) {
  for (const c of eventClients.values()) {
    try { c.send(frame) }
    catch { /* client gone */ }
  }
}

// The server is stopping (a restart for an update): open pages keep what they
// show until it is back, instead of switching to their offline look.
export function announceRestart() {
  const msg = JSON.stringify({ type: 'restarting' })
  for (const c of eventClients.values()) {
    try { c.send(msg) }
    catch { /* client gone */ }
  }
}

export function isViewed(paneId: string) {
  for (const v of eventClients.values()) if (v.pane === paneId && v.visible) return true
  return false
}
// When each conversation was last read, on any device, for the notifications the others
// still show (alertsOver.ts). In memory: a restart forgets it.
const readAt = new Map<string, number>()
export function noteRead(paneId: string, now = Date.now()) {
  const p = findPane(paneId)
  // Its machine does not answer: what is on screen is from before.
  if (!p || !reachable(p)) return
  if (readAt.size > 2000) readAt.clear()
  readAt.set(paneId, now)
}
export const lastRead = (paneId: string) => readAt.get(paneId) ?? 0
// On someone's screen, used or not: a conversation (or its terminal window)
// watched without touching it is still read at the viewed pace.
export function isShown(paneId: string) {
  for (const v of eventClients.values()) if (v.pane === paneId && (v.visible || v.shown)) return true
  return false
}

// ---------------------------------------------------------------- Codex weekly window
// Latest Codex weekly window per machine, kept across restarts (quotas.ts).
const CODEX_WEEK_FILE = path.join(DATA_DIR, 'codex-week.json')
let codexWeekWrite: Promise<unknown> = Promise.resolve()
const codexStatus = createCodexStatus({
  machineOf: (id) => {
    const m = machineOfPane(id)
    if (!m || !m.home) return null
    const exec = m.exec
    return {
      key: m.info().baseKey || m.key, label: m.label, local: m.local, home: m.home, fs: m.fs,
      online: m.local || m.status === 'online',
      exec: exec ? (script, input, timeoutMs) => exec(script, [], { input, timeoutMs }) : null,
    }
  },
  // Codex screens are not read on core: the weekly window comes from its conversation.
  readScreen: () => Promise.reject(new Error('no screen on core')),
  rolloutOf: async p => (await transcripts.locate(p))?.file || null,
  agentPid: async () => null,
  runLocal,
  writable: dirWritable,
  onChange: () => { void poll() },
  log,
  loadWeeks: () => {
    try { return JSON.parse(fs.readFileSync(CODEX_WEEK_FILE, 'utf8')) } catch { return null }
  },
  saveWeeks: (weeks) => {
    const text = JSON.stringify(weeks) + '\n'
    // One write at a time, in order: the last one wins.
    codexWeekWrite = codexWeekWrite
      .then(() => writeFileAtomic(CODEX_WEEK_FILE, text))
      .catch(() => {})
  },
})
setCodexKnownWeek((key, rolled) => codexStatus.knownWeek(key, state.panes, rolled))

// ---------------------------------------------------------------- taken back
// Messages taken back after a Stop (see interruptRestore.ts): hidden from the
// conversation, by text and time, until Claude's transcript drops them itself
// (next message written as their sibling).
const takenBack = new Map<string, { text: string, ts: string | null }[]>()
let takenBackSeq = 0
export const takenBackOf = (paneId: string) => ({ hidden: takenBack.get(paneId) || [], seq: takenBackSeq })
export function takeBack(paneId: string, item: { text: string, ts?: string | null, images?: number }): { text: string, lost: number } {
  takenBackSeq++
  takenBack.set(paneId, [...takenBackOf(paneId).hidden, { text: item.text, ts: item.ts || null }].slice(-20))
  setTimeout(poll, 50)
  // Photos Claude does not give back with the text are lost (it keeps no copy of them).
  return { text: item.text, lost: Math.max(0, (item.images || 0) - uploadNames(item.text).length) }
}

// After an interrupt: the prompt Claude put back into its field, taken out of
// it (see interruptRestore.ts). The transcript is looked for again: a brand new
// Claude's first message may be the only thing in it, and only just written.
export function takeBackFromClaude(p: Pane, io: { screen: () => Promise<string>, keys: (keys: string[]) => Promise<void> }): Promise<ChatItem | null> {
  return takeBackInterrupted({
    screen: io.screen,
    keys: io.keys,
    chat: async () => ownSends((await transcripts.chat(p, { fresh: true })).items || [], p.coreAddress ? deliveredMemory().to([p.coreAddress]) : []),
    sleep,
    pending: () => [],
  }).catch(() => null)
}

// ---------------------------------------------------------------- held messages
// Sent while Codex installs or updates itself, or queued as a Pi follow-up while
// Pi is working: typed once ready (coreHeld.ts), kept on disk across restarts.
// With the app's id (delivered.ts): typed once, listed as delivered. Checked
// as a repeat when held (prompt.post.ts), never again when typed: the user chose.
export const heldMessages: ReturnType<typeof createHeld> = createHeld((p, q, hooks) => coreSend(
  coreInputDeps(heldMessages),
  { pane_id: p.id, text: q.text, client_id: q.id, force: true },
  {
    held: q,
    typed: () => userWroteTo(pmStore(), p.coreAddress),
    beforeType: async () => {
      await hooks?.beforeType()
      const latest = findPane(p.id)
      if (!latest || latest.coreAddress !== p.coreAddress || latest.agent !== p.agent || !readyForHeld(latest)) {
        throw new HeldCancelledError()
      }
    },
    onPaste: hooks?.onPaste,
  },
), Date.now, heldFile(path.join(DATA_DIR, 'held.json')), async p => (await hcCall<{ foreground?: { pid?: number } | null }>('terminal.get', { terminal: p.coreAddress }, 3000))?.foreground?.pid)

// OpenCode panes' model (paneModels.ts); modelctl imports this file, so it is loaded on use.
const paneModels = createPaneModels({ read: p => import('./modelctl').then(m => m.currentModel(p)), changed: () => wakeCorePoll() })

// ---------------------------------------------------------------- poll
export async function poll() {
  lastCorePoll = Date.now()
  state = await readCoreState(state)
  // Core unreadable (its panes are the last known, none at startup): nothing is dropped.
  if (state.ok !== false) heldMessages.publish(state.panes)
  // The app's messages typed there lately: their "Not sent" records go (delivered.ts).
  for (const p of state.panes) {
    const ids = p.coreAddress ? deliveredMemory().ids(p.coreAddress) : []
    if (ids.length) p.delivered = ids
    const pasted = p.coreAddress ? deliveredMemory().pasted(p.coreAddress, isSending) : []
    if (pasted.length) p.unconfirmed = pasted
  }
  const coreStatus = new Map(state.panes.map(p => [p.id, p.status]))
  await coreScreens().enrich(state.panes).catch(() => {})
  // Drain held messages after screen enrichment so prompt/menu blockers are visible.
  if (state.ok !== false) {
    heldMessages.drain(state.panes)
    const returned = heldMessages.returned(state.panes)
    if (returned.length) state.returned = returned
  }
  resumeAtReset().apply(state.panes)
  notifyScreenQuestions(coreStatus)
  void coreTranscriptsOf().observe(state.panes)
  corePreviews().apply(state.panes)
  paneModels.apply(state.panes)
  // A task's question or permission gone from its agent leaves Tasks to review without the engine's pass (pmMechanic.ts).
  if (state.ok !== false) { const panes = state.panes.filter(reachable); void import('./pmMechanic').then(m => m.clearGoneWaits(pmStore(), panes)).catch(() => {}) }
  const changed = frames.next(state)
  if (changed) broadcastState(changed.frame)
}

// ---------------------------------------------------------------- core events
// One events.subscribe connection instead of a poll every second. State is
// rebuilt (debounced) on each change; machines are read again every few seconds, and the
// poll comes back to POLL_MS while the connection is down.
let pollTimer: ReturnType<typeof setTimeout> | null = null
let stopped = false
let lastCorePoll = 0
let coreSession: CoreSession | null = null
let coreAlerts: ReturnType<typeof createCoreAlerts> | null = null
// Core events come in bursts (a streaming agent, a resize): each poll is still
// debounced by `debounceMs`, and two event polls start at least `gapMs` apart,
// so a burst does not broadcast the whole state many times a second. One poll
// at a time; an event during a poll asks for another one after it.
export function corePollGate(run: () => Promise<void>, { debounceMs = 50, gapMs = 400, now = Date.now, active = (): boolean => true }: { debounceMs?: number, gapMs?: number, now?: () => number, active?: () => boolean } = {}) {
  let timer: ReturnType<typeof setTimeout> | null = null
  let busy = false
  let again = false
  let last = -Infinity
  function schedule() {
    if (timer || !active()) return
    if (busy) { again = true; return }
    timer = setTimeout(async () => {
      timer = null
      if (busy) { again = true; return }
      busy = true
      last = now()
      try { await run() } finally {
        busy = false
        if (again) { again = false; schedule() }
      }
    }, Math.max(debounceMs, last + gapMs - now()))
  }
  function cancel() {
    if (timer) clearTimeout(timer)
    timer = null
    again = false
  }
  return { schedule, cancel }
}
const corePolls = corePollGate(() => poll(), { active: () => !stopped })
const scheduleCorePoll = corePolls.schedule
/** Another poll soon, through the same debounce and gap as core's events. */
export const wakeCorePoll = () => scheduleCorePoll()

export function startPolling() {
  stopped = false
  // A send to Claude starts or ends: its "Sending…" changes on every open page now.
  onSubmittingChange(scheduleCorePoll)
  const endpoint = process.env.HC_SOCKET
  if (endpoint) {
    coreAlerts = createCoreAlerts({ settleMs: NOTIFY_SETTLE_MS, current: a => coreSession?.get(a), send: (a, k, since) => { notifyCorePane(a, k, since).catch(e => log('notification:', e.message)) } })
    coreSession = new CoreSession({ endpoint,
      onEvent: (e, before, after) => coreAlerts?.onEvent(e, before, after),
      onChange: (what) => { if (what !== 'terminal') staleCoreDocs(); scheduleCorePoll() },
      onStatus: scheduleCorePoll,
      statusTime: a => hcCall<{ status_ms?: number | null }>('terminal.get', { terminal: a }, 3000).then(t => t?.status_ms) })
    useCoreSession(coreSession)
    coreSession.start()
  }
  const loop = async () => {
    if (!coreSession?.connected || Date.now() - lastCorePoll > 5000) await poll()
    if (!stopped) pollTimer = setTimeout(loop, coreSession?.connected ? 5000 : POLL_MS)
  }
  void loop()
}

export function stopPolling() {
  stopped = true
  coreSession?.stop()
  coreAlerts?.stop()
  coreSession = null
  coreAlerts = null
  useCoreSession(null)
  corePolls.cancel()
  if (pollTimer) clearTimeout(pollTimer)
}

// ---------------------------------------------------------------- notifications
const AGENT_LABEL: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode', cursor: 'Cursor', omp: 'OMP', pi: 'Pi', agy: 'Antigravity' }
const agentLabel = (k: string | null) => (k && AGENT_LABEL[k]) || (k ? k[0]!.toUpperCase() + k.slice(1) : 'Agent')
const notificationTitle = (title: string | null) => (title || '').replace(/^[^\p{L}\p{N}]+/u, '').trim()

const isTaskAgent = async (address: string) => {
  try { const pm = pmStore(); return (await pm.enabled()) && (await pm.runs()).some(r => r.terminal === address && r.state !== 'ended') }
  catch { return false }
}

// Alfred's or a project coordinator's terminal: its coordinator exception
// decides, and its push names it (Alfred's name, else the coordinator's: projectCoordinatorName).
const coordinatorAt = async (address: string) => {
  try {
    const store = pmStore(), c = (await store.coordinators()).find(x => x.terminal === address)
    if (!c) return undefined
    const p = (await store.projects()).find(x => x.key === c.project)
    const name = p ? projectCoordinatorName(p) : (await (await import('./pmCoordinator')).alfredView({ store })).name
    return { target: coordinatorTarget(c.project), name }
  } catch { return undefined }
}

// A trust question only the screen shows, core reporting no status (Claude's box for a
// folder added with --add-dir, at its start: WHR-648): core's alerts never see it, so its
// push goes from here, once per question. Only once it stayed up SCREEN_ASK_MS: the box of
// a folder wherdr made is answered by wherdr within that time (answerOwnTrust, syncWaits).
// Also a Codex question queued mid-turn (codexAsk): core still reports the turn as working.
const SCREEN_ASK_MS = 10_000
const screenAsked = new Map<string, { asked: string, at: number, sent?: true }>()
function notifyScreenQuestions(coreStatus: Map<string, string | null | undefined>, now = Date.now()) {
  for (const p of state.panes) {
    const core = coreStatus.get(p.id)
    const trust = (!core || core === 'unknown') && /\bone\s+you\s+trust\?/.test(p.prompt?.question || '')
    const asked = (trust || (p.agent === 'codex' && core === 'working')) && p.status === 'blocked' && p.coreAddress && p.prompt ? p.prompt.identity || p.prompt.question || '' : null
    let seen = screenAsked.get(p.id)
    if (asked === null) { screenAsked.delete(p.id); continue }
    if (seen?.asked !== asked) screenAsked.set(p.id, seen = { asked, at: now })
    if (seen.sent || now - seen.at < SCREEN_ASK_MS) continue
    seen.sent = true
    notifyCorePane(p.coreAddress!, 'needs-you').catch(e => log('notification:', e.message))
  }
  for (const id of screenAsked.keys()) if (!state.panes.some(p => p.id === id)) screenAsked.delete(id)
}

// The agent's last message, whole.
const lastSaid = async (p: Pane) => (await transcripts.chat(p)).items?.findLast(i => i.role === 'assistant' && i.text.trim())?.text ?? ''

// Its machine answers: what is held of its agent is its state now, not the last one known.
function reachable(p: Pane) {
  return state.ok !== false && (state.machines?.find(m => m.key === p.machine)?.status ?? 'online') === 'online'
}

// An agent a notification tells about (alertsOver.ts); undefined while its state is not sure:
// its machine offline or reconnecting, or its wait ended a moment ago (a flicker).
export function alertAgent(pane: string) {
  const p = state.panes.find(x => x.id === pane), address = p?.coreAddress
  return p && address && reachable(p) && !coreAlerts?.justLeft(address) ? coreSession?.get(address) : undefined
}

// What its screen said at the last read (coreScreen.ts): nothing when that read failed.
export function alertScreen(pane: string) {
  const p = state.panes.find(x => x.id === pane)
  return { input: p?.interaction === 'input', ...(p?.interaction === 'native' && p.prompt ? promptAsks(p.prompt) : {}) }
}
export function askedSince(pane: string, at: number) {
  const address = state.panes.find(x => x.id === pane)?.coreAddress
  return !!address && !!coreAlerts?.askedSince(address, at)
}

// A terminal wherdr does not list, as herdr-core says of this very one: 'gone' once it ended, null when
// that is not sure. A list cannot tell: a machine slow to answer it is `connected` with no terminal
// (pmIncidents.ts askRun).
async function unlisted(address: string): Promise<CoreTerminal | 'gone' | null> {
  const slash = address.indexOf('/')
  if (!coreSession?.connected || state.ok === false) return null
  if (slash >= 0 && !state.machines?.some(m => !m.local && m.label === address.slice(0, slash) && m.status === 'online')) return null
  try {
    const t = await hcCall<CoreTerminal | null>('terminal.get', { terminal: address }, 3000)
    return t?.state === 'finished' || t?.state === 'lost' ? 'gone' : t ?? null
  } catch (e) { return e instanceof CoreError && e.kind === 'not_found' ? 'gone' : null }
}
export const terminalGone = async (address: string) => await unlisted(address) === 'gone'

// A terminal an agent opened to try something (`hc run --no-parent`): labelled as a test, or
// started in a task's worktree by neither wherdr, herdr nor the task itself. Its start folder
// counts, not where its program went since.
async function isTestTerminal(t: CoreTerminal, machine: string) {
  const labels = t.labels ?? {}
  if (labels[TEST_LABEL] === '1') return true
  if (!t.cwd || [REQUEST_LABEL, SPACE_LABEL, TAB_LABEL, WHERDR_TAB_LABEL, LABEL.task, 'wherdr.coordinator'].some(l => labels[l] !== undefined)) return false
  try {
    const pm = pmStore()
    if (!await pm.enabled()) return false
    return (await pm.runs()).some(r => r.machine === machine && !!r.worktree && (t.cwd === r.worktree || t.cwd.startsWith(`${r.worktree}/`)))
  } catch { return false }
}

async function notifyCorePane(address: string, kind: CoreAlertKind, since?: number) {
  const p = state.panes.find(x => x.coreAddress === address)
  if (!p) return
  const now = Date.now()
  const terminal = coreSession?.get(address), core = terminal?.status?.state
  // A screen read before this wait began may still show the question before it.
  const fresh = coreScreens().readAt(p.id) >= now - NOTIFY_SETTLE_MS
  if (terminal && await isTestTerminal(terminal, p.machine ?? '')) return
  const turn = terminal?.turn ?? 0, created = terminal?.created_ms
  // A question core does not report (notifyScreenQuestions): its status never says that it ended.
  const reported = core === 'blocked' || core === 'error'
  const tells = kind === 'finished' ? { kind, turn }
    : { kind: reported ? kind : 'screen' as const, turn, ...(p.prompt && (fresh || !reported) ? promptAsks(p.prompt) : {}) }
  // Before anything is left out: a turn seen on screen is told too.
  const about: Finish | null = kind === 'finished' ? await finishOf(pmStore(), address, coreSession?.get(address)?.labels, () => lastSaid(p)) : { event: 'ask' }
  if (!about || isViewed(p.id)) return
  // A project task's agent waiting for the user goes into the grouped push of what waits for the user (pmDecisions.ts).
  if (kind === 'needs-you' && await isTaskAgent(address)) return
  const { event, or, task, asks } = about
  const coordinator = await coordinatorAt(address)
  const allowed = (e: NotificationEvent) => notificationAllowed(e, state, p, { machine: p.machine ?? '', ...(coordinator ? { coordinator: coordinator.target } : {}) })
  const ws = state.workspaces.find(w => w.id === p.workspace)
  const where = [ws && ws.label, notificationTitle(p.title)].filter(Boolean).join(' · ')
  const on = state.machines && state.machines.length > 1 && p.machine ? `${state.machines.find(m => m.key === p.machine)?.label ?? p.machine} · ` : ''
  const send = async () => {
    // What it counts as says what it is told as: a question switched off is a plain finish.
    const as = await allowed(event) ? event : or && await allowed(or) ? or : null
    if (!as) return
    const { title, titleFr } = agentNotificationTitle(as === 'ask' ? 'blocked' : 'done', `${on}${coordinator?.name || agentLabel(p.agent)}`)
    const badge = state.panes.filter(x => x.status === 'blocked' || x.status === 'done').length
    // What a task's agent or a coordinator ended on stands once wherdr has stopped it: no terminal told.
    const sent = await pushSend({ title, titleFr, body: where || p.id, tag: paneTag(p.id), url: `/#/a/${encodeURIComponent(p.id)}`, badge,
      // at: when it was noticed, so that what it asks or is read from then on counts.
      about: { at: now, ...tells, ...(created === undefined ? {} : { created }), ...(kind === 'needs-you' || (!task && !coordinator) ? { terminal: address } : {}), ...(task ? { task } : {}) } })
    return sent ? as : undefined
  }
  // Held: the switches and exceptions as they are when it goes; not once it was read meanwhile, its task
  // is over, or its agent ended, was replaced, is a test or went on.
  const over = async (task: string) => {
    if (isViewed(p.id) || lastRead(p.id) >= now) return true
    const t = await pmStore().task(task).catch(() => null)
    if (t && taskFinishOver(t)) return true
    const latest = coreSession?.get(address) ?? await unlisted(address)
    if (!latest || latest === 'gone') return latest === 'gone'
    return (latest.created_ms !== undefined && created !== undefined && latest.created_ms !== created) || lostToRestart(latest)
      || (latest.turn ?? 0) !== turn || ['working', 'blocked', 'error'].includes(latest.status?.state ?? '')
      || (turn > 0 && (seenTurn(latest) ?? -1) >= turn) || isTestTerminal(latest, p.machine ?? '')
  }
  if (task) holdFinish(task, async () => { if (!await over(task)) await send() }, undefined, since)
  else if (await send() !== 'ask' && asks) await asksNotTold(pmStore(), address, asks)
}
