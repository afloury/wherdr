import { RESTART_REASONS, type CoreTerminal } from '../../../shared/coreInventory'
import { closedForRebuildableCleanup } from '../../../shared/pm/cleanup'
import type { Run, Task } from '../../../shared/pm/run'
import type { Observation, Owner } from './records'

export interface Evidence {
  generation: string
  machine: string
  terminal?: CoreTerminal
  terminalExpired?: boolean // terminal.get no longer knows it (not_found)
  confirmedEnd?: boolean // an earlier pass confirmed this owner's end and persisted it
  runs: Run[]
  tasks: Task[]
  online: boolean
  observedExit: boolean
  resumed: boolean
}

// Whether `live` may have taken up the conversation of the session that ended.
// Claude and Codex do not always say which one they take up: then it may be this one.
export function mayResume(owner: Owner, { owner: live, alive, ended }: Observation) {
  if (live.id === owner.id || !alive || ended || live.program !== owner.program || live.agent !== owner.agent) return false
  return live.session === owner.session || (!!live.resumes && (live.session === live.id || owner.session === owner.id))
}

// A missing terminal is not an exit notification. In particular, a restart
// may leave a finished record, a shell or no record at all while restoring.
export function endRefusal({ owner, alive, ended, unreadable }: Observation, e: Evidence): string | undefined {
  if (!e.generation || owner.generation !== e.generation) return 'Cleanup is off for this session'
  if (!e.online) return 'Machine offline'
  if (unreadable) return 'Could not read the session record'
  if (e.resumed) return 'Session resumed'
  const childReturned = !!owner.parent && ended && alive
  const t = e.terminal
  // herdr-core forgets a finished terminal after a day: only an end already
  // confirmed survives that, and never while the owner's process still runs.
  const expired = !t && e.terminalExpired && e.confirmedEnd && !alive
  if (owner.terminal && !expired) {
    if (!t?.state || t.state === 'lost' || RESTART_REASONS.includes(t.reason ?? '')) return 'Waiting for session recovery'
    if (!childReturned && (t.state !== 'finished' || !['exited', 'killed', 'signaled'].includes(t.reason ?? ''))) return 'Session still open'
    if (childReturned && t.state !== 'live') return 'Waiting for session recovery'
  }
  // A shell outlives the sessions started in it; lost to a restart, it did not end them.
  if (owner.shell && !(e.terminalExpired && e.confirmedEnd) && (!t?.state || t.state === 'lost' || RESTART_REASONS.includes(t.reason ?? ''))) return 'Waiting for session recovery'
  if (alive && !childReturned) return 'Session still open'
  if (!ended && !e.observedExit && !owner.terminal) return 'Session exit not confirmed'
  const run = owner.run && e.runs.find(r => r.id === owner.run && r.machine === e.machine)
  if (owner.run && (!run || (owner.task && owner.task !== run.task))) return 'Could not verify the task run'
  const taskId = owner.task || (run && run.task)
  if (taskId) {
    const task = e.tasks.find(t => t.id === taskId)
    if (!task || task.move || (task.machine !== undefined && task.machine !== e.machine)) return 'Task still open or moved'
    const runs = e.runs.filter(r => r.task === taskId)
    // A returned sub-agent's checkouts need not wait for the task its parent still runs.
    if (childReturned && run && run.state === 'running') {
      if (task.stopped || task.parked) return 'Task paused'
      if (runs.some(r => r.state === 'starting')) return 'Waiting for session recovery'
    } else {
      if (!closedForRebuildableCleanup(task)) return 'Task still open or moved'
      if (runs.some(r => r.state !== 'ended')) return 'Task still running'
    }
  }
}
