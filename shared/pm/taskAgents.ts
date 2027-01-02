// What a task's agent is doing, for its sidebar row (GET /api/pm/agents): the
// task it works on and its role there. Rows stay herdr-core's own (one per
// pane, its own status and group); this only names them.
import type { PlannedStep } from './steps'
import type { AgentWait, Run, Task } from './run'
import { taskRun } from './attempts'
import { HANDLE_AFTER_MS, stallOf, taskWait } from './blocked'
import { recovering } from './incident'
import { HELD_MERGES, mergeWaits, queueHeld } from './mergeQueue'
import { needsHumanOpen } from './needsHuman'

// dev: the worker on its step; fix: the worker sent back (review, red CI,
// a failed action, the user); catch-up: the worker merging the base.
export type AgentRole = 'dev' | 'review' | 'fix' | 'catch-up'
// reserve: a reviewer kept between rounds, not reviewing now. step: its task's
// started step (its id: work, review…), for the coordinator row's chips.
export interface TaskAgent {
  task: string, shown: string, title: string, role: AgentRole, reserve?: true, step?: string
  waiting?: AgentWait
  intervention?: true
  interventionSince?: number // A request can begin without a change to the terminal.
}

// The engine's own sends to the worker during a later step (pmMechanic.ts logs `<move>: <result>`).
const SENT = /^(catch-up|ci-to-agent): (sent to the agent|started the worker again)/

export function agentRole(task: Task, plan: PlannedStep[], run: Pick<Run, 'role'>): Pick<TaskAgent, 'role' | 'reserve'> {
  const s = task.step
  const step = s?.started ? plan[s.at] : undefined
  if (run.role === 'reviewer') return step?.holder === 'reviewer' ? { role: 'review' } : { role: 'review', reserve: true }
  // The engine's latest send to the worker since the step began says what it does now.
  const sent = (task.log ?? []).findLast(e => e.by === 'engine' && e.at >= (s?.since ?? 0) && SENT.test(e.text))
  if (sent) return { role: sent.text.startsWith('catch-up') ? 'catch-up' : 'fix' }
  return { role: step?.holder === 'worker' && (s?.backFrom || s?.fix) ? 'fix' : 'dev' }
}

// The key of a task's agent by its terminal's wherdr.task and wherdr.role
// labels: an address never holds '#'.
export const labelKey = (task: string, role: string) => `${task}#${role}`

function taskIntervention(task: Task, s: NonNullable<Task['step']>): boolean {
  if (task.state === 'waiting') {
    if (task.waitKind === 'question' || task.waitKind === 'permission') return true
    return !recovering(task) && task.waitKind !== 'auth' && !task.parked
  }
  const turn = s.yourTurn?.reason
  if (turn === 'timeout' || turn === 'rounds') return true
  // A refused action superseded by a queue hold is no longer the user's.
  return !!turn && !s.agent && !s.caughtUp && !s.mergeWait && !(turn === 'action' && queueHeld(task))
}

// Every running agent of a task, by its herdr-core address; and each role a
// task ever ran, by its labels (labelKey), for a terminal whose address or run
// changed (re-attached after a core restart, resumed after a crash).
export function taskAgents(tasks: Task[], runs: Run[], planOf: (t: Task) => PlannedStep[], shownOf: (id: string) => string, now = Date.now()): Record<string, TaskAgent> {
  const out: Record<string, TaskAgent> = {}
  const byId = new Map(tasks.map(t => [t.id, t]))
  for (const run of runs) {
    const task = byId.get(run.task)
    // A done task whose agents all ended has no row.
    if (!task || (task.step?.done && run.state === 'ended')) continue
    const plan = planOf(task), step = task.step?.started ? plan[task.step.at]?.id : undefined
    const agent: TaskAgent = { task: task.id, shown: shownOf(task.id), title: task.title, ...agentRole(task, plan, run), ...(step ? { step } : {}) }
    out[labelKey(task.id, run.role)] = agent
    if (!run.terminal || run.state === 'ended') continue
    out[run.terminal] = agent
    // Labels can also match an old pane. Only the current terminal inherits live status.
    const s = task.step
    if (!s?.started || s.done || task.stopped || task.closed || task.archived || run.state !== 'running'
      || run.startedAt > now || taskRun(runs, task, run.role) !== run) continue
    const human = needsHumanOpen(task), current = plan[s.at]
    const assigned = task.waitKind ? task.run === run.id
      : run.role === (s.agent || human || current?.holder !== 'reviewer' ? 'worker' : 'reviewer')
    if (human || taskIntervention(task, s)) {
      const interventionSince = human?.at ?? (task.state === 'waiting' && task.waitKind ? task.waitAt : undefined)
      if (assigned) out[run.terminal] = { ...agent, intervention: true, interventionSince }
      continue
    }
    const stall = assigned && task.stall && stallOf(task, plan, now)
    if (stall && stall.cause === task.stall?.cause && now >= stall.since + HANDLE_AFTER_MS) {
      out[run.terminal] = { ...agent, intervention: true, interventionSince: stall.since + HANDLE_AFTER_MS }
      continue
    }
    if (run.role !== 'worker' || !current || task.state !== 'working' || task.parked || s.agent || s.catchUp) continue
    // A restart can also hold the queued action. Keep the original merge step's clock.
    const since = queueHeld(task) ? s.since ?? s.watch?.from : s.mergeWait ? s.watch?.from : undefined
    if (since !== undefined && HELD_MERGES.has(current.action?.kind ?? '')) {
      const ids = mergeWaits(task, tasks)
      if (ids.length) out[run.terminal] = { ...agent, waiting: { kind: 'dependency', since, detail: ids.map(shownOf).join(', ') } }
      continue
    }
    const waiting = taskWait(task, plan, now, 'agent')
    if (waiting) out[run.terminal] = { ...agent, waiting }
  }
  return out
}
