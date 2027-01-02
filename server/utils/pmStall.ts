// A stalled task, on each engine pass (pm/blocked.ts): its stall saved on the
// task, the agent nudged once per cause, restarted once if that did not do,
// then handed to the user once (Tasks to handle, a 'stuck' notification).
// The nudge and the restart are the engine's tries (selfFix.ts): the
// coordinator is woken only once both failed. Each step goes to the task's log.
import { SCRIPT } from '../../shared/pm/actions'
import { backToWork, failingTests, nudgeText, stallMoves, stallOf, type Stall } from '../../shared/pm/blocked'
import type { PlannedStep } from '../../shared/pm/steps'
import type { Run, Task } from '../../shared/pm/run'
import { taskRun } from '../../shared/pm/attempts'
import type { actionShell } from './pmActions'
import type { PmLaunchDeps } from './pmLaunch'
import type { PmStore } from './pmStore'
import { notificationAllowed } from './notificationRules'
import { pushSend } from './push'
import { reviveWorker } from './pmRelease'
import { noteFix } from '../../shared/pm/selfFix'
import { sameTurn } from '../../shared/pm/move'
import { showIds, shownTaskId } from '../../shared/pm/projectKey'
import { killTerminal } from './pmProcs'

// shown: the task id as the user sees it (CMP-9, not its fixed CP-9).
export type StallNotify = (task: Task, s: Stall, shown: string) => Promise<number>

const pushNotify: StallNotify = async (task, s, shown) =>
  await notificationAllowed('stuck', { workspaces: [] }, undefined, { machine: task.machine ?? '', project: task.project, board: true })
    ? pushSend({ title: `${shown} needs you`, body: `${task.title}: stalled, ${s.reason}`, tag: `pm-stall-${task.id}`, url: `/#/board?task=${encodeURIComponent(task.id)}` })
    : 0

// The agent the stall waits on: the step's holder (idle), else the worker (red CI).
const agentOf = (task: Task, plan: PlannedStep[], runs: Run[], s: Stall) => {
  const role = s.cause.startsWith('idle:') ? plan[task.step!.at]?.holder : 'worker'
  return role === 'worker' || role === 'reviewer' ? taskRun(runs.filter(r => r.state !== 'ended' && r.terminal), task, role) : undefined
}

// A change made on the task as it is now, while it is still at the turn `read` was (sameTurn): what was
// recorded during a wait stays. Null, nothing written: it moved on (a Stop, another step), the next pass reads it again.
export const writeTurn = (store: Pick<PmStore, 'updateTask'>, read: Task, change: (t: Task) => Task | null, text?: string) =>
  store.updateTask(read.id, x => (sameTurn(x, read) ? change(x) : null), text ? { by: 'engine', text } : undefined)

// What a stall is read from, beside the turn: a word to its agent meanwhile (backToWork) starts it again.
const stallFacts = (t: Task) => JSON.stringify([t.idle, t.ci, t.mech, t.stall, t.stalls])

// Null: the task moved on meanwhile, nothing more is done from this copy.
export async function noteStall(deps: PmLaunchDeps, task: Task, plan: PlannedStep[], runs: Run[], worktree: string,
  sh: ReturnType<typeof actionShell>, now: number, notify: StallNotify = pushNotify): Promise<Task | null> {
  const { store } = deps
  const write = (change: Partial<Task>, text?: string) => writeTurn(store, task, x => (stallFacts(x) === stallFacts(task) ? { ...x, ...change } : null), text)
  const s = stallOf(task, plan, now)
  if (!s) return task.stall ? write({ stall: undefined }, `stall over: ${task.stall.reason}`) : task
  // Its agent has no model and is being ended (watchdog.ts): nothing is sent to it, nor started beside it.
  const moves = { ...stallMoves(task, s, now), ...(agentOf(task, plan, runs, s)?.ending ? { nudge: false, restart: false } : {}) }
  const tests = async (st: Stall) => st.cause.startsWith('red:') ? failingTests((await sh(SCRIPT.failedLog, [worktree, st.cause.slice(4)]).catch(() => null))?.out ?? '') : []
  const seen = task.stalls?.[s.cause] ?? { since: s.since }
  // Noted before anything is sent: one nudge and one hand-over per cause, whatever fails.
  const keep = Object.entries({ ...task.stalls, [s.cause]: { ...seen, ...(moves.nudge ? { nudged: now } : {}), ...(moves.restart ? { restarted: now } : {}), ...(moves.handle ? { handled: now } : {}) } }).slice(-10)
  const tried = moves.nudge ? 'a nudge of the agent' : moves.restart ? 'a restart of the agent' : undefined
  const next = { stall: s, stalls: Object.fromEntries(keep), selfFix: noteFix(task, 'stall', now, tried) }
  const known = task.stall?.cause === s.cause
  if (known && !moves.nudge && !moves.restart && !moves.handle && task.stall!.since === s.since) return task
  let out = await write(next, known ? undefined : `stalled: ${s.reason}`)
  // What was sent is only a log line, on the task as it is now.
  const sentLine = async (read: Task, text: string) => {
    const t = await store.updateTask(task.id, x => x, { by: 'engine', text })
    return t && sameTurn(t, read) ? t : null
  }
  if (out && moves.nudge) {
    const agent = agentOf(task, plan, runs, s)
    const failing = await tests(s)
    const sent = agent && await deps.call('terminal.send', { terminal: agent.terminal, text: showIds(await store.projects(), nudgeText(s, failing)) }, 30000).then(() => true, () => false)
    out = await sentLine(out, sent
      ? `nudged the ${agent.role}${failing.length ? ` with the failing tests: ${failing.join('; ')}` : ''}`
      : 'could not nudge the agent: its terminal is gone')
  }
  if (out && moves.restart) out = await restart(deps, out, plan, agentOf(task, plan, runs, s), s, () => tests(s))
  if (out && moves.handle) {
    // Not once its agent was sent back to work meanwhile: the hand-over noted above is gone (backToWork).
    out = await writeTurn(store, out, x => (x.stalls?.[s.cause]?.handled === now ? x : null), `still stalled after 30 min: in Tasks to handle (${s.reason})`)
    if (!out) return null
    const n = await notify(out, s, shownTaskId(await store.projects(), out.id)).catch(() => 0)
    out = await sentLine(out, n ? `notified the user (${n} device${n > 1 ? 's' : ''})` : 'no notification sent (none allowed or no device)')
  }
  return out
}

// Still stalled after its nudge: the agent is ended and started again. A red
// CI's worker starts again in its worktree with the nudge; the holder of an
// idle step is told its step again by the next advance pass (pmAdvance.ts),
// which starts a new one. Null: the task moved on meanwhile (stopped: never started again).
async function restart(deps: PmLaunchDeps, task: Task, plan: PlannedStep[], agent: Run | undefined, s: Stall, tests: () => Promise<string[]>): Promise<Task | null> {
  const { store } = deps
  if (agent) {
    if (agent.terminal) await killTerminal(deps, agent.terminal).catch(() => {})
    await store.saveRun({ ...agent, state: 'ended', endedBy: 'released', stalled: true })
  }
  const role = agent?.role ?? (s.cause.startsWith('red:') ? 'worker' : plan[task.step!.at]?.holder)
  if (s.cause.startsWith('red:')) {
    const text = nudgeText(s, await tests()), fresh = await store.task(task.id)
    if (!fresh || !sameTurn(fresh, task)) return null
    const t = await reviveWorker(deps, task.id, 'restarted: stalled after its nudge', text)
    return t ?? store.updateTask(task.id, x => x, { by: 'engine', text: 'could not restart the worker now: no room, tried again later' })
  }
  const { told: _, ...step } = task.step!
  return writeTurn(store, task, x => ({ ...x, step }), `restarted the ${role}: still stalled 10 min after its nudge`)
}

// The task's agent is back to work (pm/blocked.ts backToWork): saved, with a
// line in its log saying who. by: the log's author; who: who sent it back.
export async function noteBack(store: Pick<PmStore, 'logTask'>, task: Task, plan: PlannedStep[], by: string, who: string, now = Date.now()): Promise<Task> {
  const back = backToWork(task, plan, now)
  return back ? store.logTask(back, by, `back to work: ${who}`) : task
}
