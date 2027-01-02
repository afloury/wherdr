import type { Task } from './run'
import { recovering } from './incident'

export interface Triage {
  id: string
  key: string
  owner: string
  since: number
  reason: string
  step: string
  released?: string
  releasedAt?: number
  queued?: true
  resolved?: true
  notified?: true
}

export const TRIAGE_MS = 15 * 60_000

// Read the same deadline on every surface, even before the first tick after a restart.
export function triageOf(task: Pick<Task, 'triage'>, now = Date.now()) {
  const t = task.triage
  if (!t || t.resolved) return
  return !t.released && now >= t.since + TRIAGE_MS
    ? { ...t, released: 'The coordinator did not answer within 15 minutes.', releasedAt: t.since + TRIAGE_MS } : t
}

// A step visit survives a retry and work delegated to the agent. A new visit
// (including a send-back) is a new opportunity, not another try at the old one.
export function stepFailure(task: Task, prior?: Triage) {
  const s = task.step
  if (!s?.started || s.done || task.stopped || task.archived !== undefined || task.parked || task.needsHuman || task.waitKind || s.waitUser || recovering(task)) return
  // Replanning can renumber the step without beginning another visit.
  const visit = s.since ?? `at:${s.at}`, turn = s.yourTurn
  // An automatic retry clears the turn while the action runs. Keep the same
  // wake and deadline; handing work to an agent instead ends the hold.
  if (s.acting && !turn && task.state === 'working' && prior && !prior.resolved && prior.key === `${visit}:action`)
    return { key: prior.key, reason: prior.reason }
  if (turn && turn.reason !== 'action' && turn.reason !== 'timeout') return
  const stall = task.stall && task.selfFix?.block === 'stall' && task.selfFix.woke ? task.stall : undefined
  const worker = s.agent?.told === 'coordinator' && s.agent.waits
  const reason = task.state === 'waiting' ? task.waiting || 'The step cannot continue' : turn?.error || turn?.badge || worker || stall?.reason
  if (!reason || /is protected:|only (?:you|the user) may|admin(?:istrator)? password|requires? (?:a )?login/i.test(reason)) return
  const kind = turn?.reason ?? (worker ? 'worker' : task.state === 'waiting' ? 'waiting' : stall!.cause)
  return { key: `${visit}:${kind}`, reason }
}
