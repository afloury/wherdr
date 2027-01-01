// Agents of a task that waits for the user, or in the merge queue, are ended once idle for
// the project's releaseIdleMinutes (10 unless set; never: kept), and 30 minutes after the user's last message to one of them, never while its
// conversation is open: pmTalk.ts), every minute from the mechanic's pass, and
// its worker starts again in the same worktree when the task needs it: a
// send-back, a conflict, red CI, or the user opening its conversation
// (wakeReleased). The rules are in shared/pm/release.ts.
import { LABEL, type LabelledTerminal, type Run, type Task } from '../../shared/pm/run'
import { taskWorker } from '../../shared/pm/attempts'
import { CODEX_SESSION_SCRIPT, PUSH_LEFT_SCRIPT, idleSince, releaseDue, roomWanted, waitsForUser, waitsInQueue, wasReleased } from '../../shared/pm/release'
import { DEFAULT_RELEASE_IDLE_MIN, releaseIdleMs, releaseIdleText, releasedWhy } from '../../shared/pm/releaseIdle'
import { isThrottleHold, roomShort, throttleReason } from '../../shared/pm/placement'
import { HerdrError } from './herdr'
import { talkOf } from './pmTalk'
import { errorText } from '../../shared/pm/actions'
import { handoverText, revivedText } from '../../shared/pm/stop'
import { movingNow, movingText } from '../../shared/pm/move'
import { runOn, startTask, type PmLaunchDeps } from './pmLaunch'
import { actionShell } from './pmActions'
import { endAgents, load } from './pmStop'
import { forgetMemory, machineCapacity } from './pmMemory'
import type { PmStore } from './pmStore'
import { keptSession, lostNote } from './pmSession'
import { placeFor } from './pmPlace'
import { reviveWeight, weightOf } from '../../shared/pm/weight'

type StartWait = NonNullable<Task['startWait']>
type StatusTerminal = LabelledTerminal & { status?: string | { state?: string } | null }
const busyNow = (t?: StatusTerminal) => {
  const s = typeof t?.status === 'string' ? t.status : t?.status?.state
  return !t || (t.state !== 'finished' && (s === 'working' || s === 'blocked'))
}

// Task id → since when its agents are idle while it waits for the user. In
// memory: a restart starts the idle time again.
const idle = new Map<string, number>()
const unpushedLogged = new Set<string>()

// The task branch's commits not on origin yet, pushed before its agents go:
// pushed, nothing to push, or why not.
async function pushLeft(deps: PmLaunchDeps, run: Run): Promise<{ error?: string, pushed?: true }> {
  const r = await Promise.resolve().then(() => actionShell(deps, runOn(deps, run))(PUSH_LEFT_SCRIPT, [run.worktree, run.branch])).catch((e: Error) => ({ code: 1, out: e.message }))
  const last = (s: string) => s.trim().split('\n').pop()?.trim().slice(0, 300) ?? ''
  return r.code === 0 ? (last(r.out) === 'pushed' ? { pushed: true } : {}) : { error: last(errorText(r)) || 'git push failed' }
}

export async function releaseIdle(deps: PmLaunchDeps, now = Date.now()) {
  const { store } = deps
  const { terminals } = await deps.call<{ terminals: StatusTerminal[] }>('terminal.list', { all: true, labels: { [LABEL.install]: await store.install() } }, 8000)
  const runs = (await store.runs()).filter(r => r.state !== 'ended')
  const released: string[] = []
  const tasks = await store.tasks()
  // Read each pass: a changed setting takes effect at once.
  const limits = new Map((await store.projects()).map(p => [p.key, p.releaseIdleMinutes]))
  for (let task of tasks) {
    const limit = limits.get(task.project)
    const mine = runs.filter(r => r.task === task.id)
    // A run still starting has no terminal yet: busy.
    const busy = mine.some(r => !r.terminal || busyNow(terminals.find(x => x.address === r.terminal)))
    const since = mine.length ? idleSince(idle.get(task.id), task, busy, now) : undefined
    if (since === undefined) { idle.delete(task.id); continue }
    idle.set(task.id, since)
    const due = releaseDue(since, now, talkOf(mine.map(r => r.terminal), now), mine.some(r => roomWanted(tasks, r.machine)), releaseIdleMs(limit))
    if (!due) continue
    // Committed work is never left unpushed: pushed first, or its agents stay (tried again once idle for the limit again).
    const worker = taskWorker(mine, task)
    const push = worker ? await pushLeft(deps, worker) : {}
    if (push.error) {
      idle.set(task.id, now)
      if (!unpushedLogged.has(task.id)) await store.logTask(task, 'engine', `kept its agents: could not push the branch's unpushed commits (${push.error})`)
      unpushedLogged.add(task.id)
      continue
    }
    unpushedLogged.delete(task.id)
    idle.delete(task.id)
    if (push.pushed) task = await store.logTask(task, 'engine', 'pushed the branch\'s unpushed commits before releasing its agents')
    const cut = due === 'cut' ? ', the 30 minutes kept after your last message cut short: a task waiting to start needs the memory' : ''
    const t = await store.logTask(task, 'engine', `released its agents: idle for ${releaseIdleText(limit)} while the task waits ${waitsInQueue(task) && !waitsForUser(task) ? 'in the merge queue' : 'for you'}${cut}; they start again when it needs them, or when you open the worker's conversation`)
    await endAgents(deps, t, 'released', ' to free memory', { idleLimit: limit ?? DEFAULT_RELEASE_IDLE_MIN })
    released.push(task.id)
  }
  return released
}

// A Codex worker's conversation id, never pinned at launch: found in its
// machine's Codex sessions (CODEX_SESSION_SCRIPT); undefined when not found.
export async function codexSession(deps: PmLaunchDeps, run: Run): Promise<string | undefined> {
  const mins = String(Math.max(1, Math.ceil((Date.now() - run.startedAt) / 60_000) + 1))
  const r = await Promise.resolve().then(() => actionShell(deps, runOn(deps, run))(CODEX_SESSION_SCRIPT, [run.instructions, mins])).catch(() => ({ code: 1, out: '' }))
  const id = r.code === 0 ? r.out.trim().split('\n').pop()?.trim() : undefined
  return id && /^[0-9a-f-]{36}$/.test(id) ? id : undefined
}

// Why the project's throttle holds an agent start on this machine now.
export const throttleOn = async (deps: PmLaunchDeps, percent: number | undefined, machine: string) =>
  percent === undefined ? undefined : throttleReason(await machineCapacity(deps, machine), percent)

// A restart queued again adds to the queued one: no sender's message is lost,
// and the engine's retry of the same request repeats nothing.
function addTo(was: StartWait | undefined, next: StartWait | undefined): StartWait | undefined {
  if (was?.kind === 'reviewer' && next?.kind === 'reviewer') return next.out ? next : was
  if (was?.kind !== 'revive' || next?.kind !== 'revive') return next ?? was
  const join = (a: string | undefined, b: string | undefined, sep: string) => !a ? b : !b || a === b || a.split(sep).includes(b) ? a : `${a}${sep}${b}`
  const message = join(was.message, next.message, '\n\n'), resume = join(was.resume, next.resume, '\n\n') ?? was.resume
  return { kind: 'revive', why: join(was.why, next.why, '; ')!, message, stopped: was.stopped ?? next.stopped, resume }
}

// A start the throttle holds: the task goes to To do with the request, unless
// it moved on since it was read (stopped, another run or step).
export async function queueStart(store: PmStore, read: Task, by: string, hold: string, startWait?: StartWait, patch: Partial<Task> = {}): Promise<Task> {
  // Logged once: the hold's numbers change at every retry.
  const log = read.state === 'todo' && isThrottleHold(read.held) ? undefined : { by, text: hold }
  const saved = await store.updateTask(read.id, x => (x.run !== read.run || x.stopped?.at !== read.stopped?.at || x.step?.at !== read.step?.at || x.step?.done !== read.step?.done
    ? null
    : { ...x, ...patch, state: 'todo', held: hold, waiting: undefined, waitKind: undefined, startWait: addTo(x.state === 'todo' ? x.startWait : undefined, startWait) }), log)
  return saved ?? await store.task(read.id) ?? read
}

// The worker restart queued on a task, tried now; undefined: none queued.
export async function startQueuedRevive(deps: PmLaunchDeps, task: Task): Promise<Task | undefined> {
  const w = task.state === 'todo' && !task.stopped ? task.startWait : undefined
  if (w?.kind !== 'revive') return
  const t = await reviveWorker(deps, task.id, w.why, w.message, undefined, w.stopped, w.resume) ?? await deps.store.task(task.id) ?? task
  return t.state === 'working' && t.parked ? deps.store.saveTask({ ...t, parked: undefined }) : t
}

const heldLogged = new Set<string>()
// The released worker again, in its worktree, with a handover note; `now`:
// what it is to do first (red CI, a conflict), when the step itself does not
// say it. No room on its machine: not now, tried again on a later pass (undefined;
// onHold gets why). Throttled: queued in To do with the request (queueStart). stopped: why its handover says it was stopped. resume: the
// worker's conversation is taken up again (keptSession; Codex's when found), with
// that first message ('': none). Not given: an omp worker's still is, told to read
// its handover (revivedText). An omp worker that stalled (Run.stalled): a new agent.
export async function reviveWorker(deps: PmLaunchDeps, id: string, why: string, now?: string, onHold?: (hold: string) => void, stopped?: string, resume?: string): Promise<Task | undefined> {
  const { store } = deps
  const { task, plan } = await load(deps, id)
  const move = movingNow(task)
  if (move) return void onHold?.(movingText(move))
  const worker = taskWorker(await store.runs(), task)
  if (!worker) return
  const t = await store.workflow(task.project).catch(() => null)
  const was = task.state === 'todo' && task.startWait?.kind === 'revive' ? task.startWait : undefined
  const request = { kind: 'revive' as const, why, message: now, stopped, resume }
  const weight = reviveWeight(weightOf(t, task).weight, task.step && plan[task.step.at], task.step?.shots)
  const placed = await placeFor(deps, task, { weight })
  if ('hold' in placed) {
    onHold?.(placed.hold)
    if (was || isThrottleHold(placed.hold)) return queueStart(store, task, 'engine', placed.hold, request, { stopped: undefined })
    if (!heldLogged.has(id)) await store.logTask(task, 'engine', `the worker starts again once there is room (${why}): ${placed.hold}`)
    return void heldLogged.add(id)
  }
  heldLogged.delete(id)
  const asked = was && addTo(was, request)
  if (asked?.kind === 'revive') {
    ({ why, message: now, resume, stopped } = asked)
    // Keep the original resume text separate until delivery, even across repeated retries.
    if (resume !== undefined && now && resume !== now) resume = [resume, now].filter(Boolean).join('\n\n')
  }
  stopped ??= releasedWhy(worker.idleLimit)
  forgetMemory(worker.machine)
  const omp = worker.program === 'omp'
  // An omp start may still turn out a new agent (its session refused, its model changed): its note has the message too.
  const todo = now ?? (omp ? resume : undefined)
  const work = todo ? `\nWhat to do now:\n\n${todo}\n` : ''
  const handover = handoverText({ ...task, stopped: { by: 'the engine', why: stopped, at: Date.now() } }, plan, worker.branch) + work
  // A stalled omp worker (pmStall.ts) never gets its stalled conversation back, whatever the caller passes.
  const text = omp && worker.stalled ? undefined : resume ?? (omp ? `${revivedText(why, worker.instructions)}\n${work}`.trimEnd() : undefined)
  const kept = text === undefined ? {} : await keptSession(deps, worker)
  const session = kept.session ?? (text !== undefined && worker.program === 'codex' ? await codexSession(deps, worker) : undefined)
  const started = await startTask(deps, id, { handover, revive: true, ...(session ? { resume: { session, ...(text ? { text } : {}), program: worker.program, agent: worker.agent, model: worker.model } } : {}) })
  if (started.state !== 'working') return store.logTask(started, 'engine', `could not start the worker again (${why}): ${started.waiting ?? ''}`)
  // The handover gives the step's text: not sent again.
  const step = started.step && { ...started.step, told: started.step.since }
  // Handed work that waited in To do reached its worker only now.
  if (was && step?.agent) step.agent = { ...step.agent, waits: undefined, revived: Date.now() }
  return store.logTask({ ...started, step }, 'engine', `started the worker again in its worktree: ${why}${lostNote(kept.lost)}`)
}

// The user opens the conversation of a worker the engine released: started
// again in its worktree, its conversation taken up again with no message (no
// model turn until the user writes): Claude's pinned id, omp's recorded session,
// Codex's found in its sessions; none known: a new one reads the handover.
// Refused with why when it cannot.
export async function wakeReleased(deps: PmLaunchDeps, id: string): Promise<Task> {
  const task = await deps.store.task(id)
  if (!task || !wasReleased(taskWorker(await deps.store.runs(), task))) throw new HerdrError('refused', 'Its worker was not released')
  let hold = ''
  const t = await reviveWorker(deps, id, 'the user opened its conversation', undefined, (h) => { hold = h }, undefined, '')
  if (t?.state === 'todo' && t.startWait?.kind === 'revive') return t
  if (t?.state !== 'working') throw new HerdrError('refused', hold ? `Not enough room to start it again now: ${roomShort(hold) ?? hold}` : `It could not start again: ${t?.waiting ?? 'try again later'}`)
  return t
}
