// The engine's watchdog, every minute after the other passes: a working task
// whose current step's holder has had no running agent for AGENTLESS_MS is
// started again (the worker in its worktree with a handover, an omp one in its
// conversation; the reviewer by the next advance pass). Its machine offline or paused, no room, or the start
// refused: the status line says why; at the second failure the coordinator is
// woken once. The rules are in shared/pm/watchdog.ts.
import { LABEL, staleStarts, taskPlan, type Task } from '../../shared/pm/run'
import { lostToRestart } from '../../shared/coreInventory'
import { ownLast, taskRun, taskWorker } from '../../shared/pm/attempts'
import { MACHINE_OFFLINE, MACHINE_PAUSED } from '../../shared/pm/release'
import { isReadHold } from '../../shared/pm/sentinel'
import { AGENTLESS_WHY, agentlessText, agentNeeded, reviewRestartRefusal, reviewRestarted, watchAgent, watchFailed, type AgentWatch } from '../../shared/pm/watchdog'
import { isPaused, type Project } from '../../shared/pm/project'
import { showIds } from '../../shared/pm/projectKey'
import { reviveWorker } from './pmRelease'
import { HerdrError } from './herdr'
import { killTerminal } from './pmProcs'
import { askRun, type CoreList } from './pmIncidents'
import { agentIn, askRuns } from './pmPresence'
import { beingStarted, changeRun, type PmLaunchDeps } from './pmLaunch'

// Task id → its missing agent's watch. In memory: a restart starts the minutes again.
const watches = new Map<string, AgentWatch>()

// The review started again (the user's Restart the review, a coordinator's
// tell --fix, the watchdog): its reviewer ends, killed if still there, and the
// next advance pass starts a new one on the branch's current head.
export async function restartReview(deps: PmLaunchDeps, id: string, by: string, text: string): Promise<Task> {
  const { store } = deps
  const task = await store.task(id), p = task && (await store.projects()).find(x => x.key === task.project)
  const t = p && await store.workflow(p.key).catch(() => null)
  if (!task || !p || !t) throw new HerdrError('not_found', 'Unknown task')
  const plan = taskPlan(t, task, p)
  const why = reviewRestartRefusal(task, plan)
  if (why) throw new HerdrError('refused', why)
  const run = taskRun(await store.runs(), task, 'reviewer')
  if (run && run.state !== 'ended') {
    if (run.terminal) await killTerminal(deps, run.terminal).catch(() => {})
    await store.saveRun({ ...run, state: 'ended', endedBy: 'stopped' })
  }
  return store.logTask(reviewRestarted((await store.task(id))!, plan, Date.now()), by, text)
}

// Why its machine takes no agent now: offline, or paused for the project.
function machineWait(deps: PmLaunchDeps, p: Project, machine: string) {
  const m = deps.machines().find(x => x.key === machine)
  if (!m || (!m.local && m.status !== 'online')) return MACHINE_OFFLINE
  return isPaused(p, machine) ? MACHINE_PAUSED : undefined
}

// wake: the task's coordinators woken with why; returns who was (pmWakes's wakeCoordinators).
export async function watchAgents(deps: PmLaunchDeps, wake: (task: Task, why: string) => Promise<string[]>, now = Date.now()) {
  const { store } = deps
  const install = await store.install()
  const { terminals, machines } = await deps.call<CoreList>('terminal.list', { all: true, labels: { [LABEL.install]: install } }, 8000)
  // A start never confirmed: its terminal adopted by its labels, else the run ends (lost).
  // The one that has the task ends last (ownLast): ended first, it would leave the task to another one lost in the same pass.
  // One whose start this process still holds is left to it, however long it takes.
  const stale = staleStarts((await store.runs()).filter(r => !beingStarted(r)), terminals, install, now)
  const away = new Set<string>()
  const missing = stale.filter(f => {
    if (f.state !== 'lost') return false
    const m = deps.machines().find(x => x.key === f.run.machine)
    if (m && !m.local && (m.status === 'offline' || machines?.some(x => x.name === m.label && x.state !== 'connected'))) {
      away.add(f.run.id)
      return false
    }
    return true
  })
  const answers = await askRuns(deps, missing.map(f => f.run))
  for (const f of ownLast(stale.map(x => x.run), await store.tasks()).map(r => stale.find(x => x.run === r)!)) {
    // Only its machine can say it never started. While away, keep the receipt.
    if (away.has(f.run.id)) continue
    const asked = answers.get(f.run.id)
    if (asked?.is === 'unread' && deps.machines().some(m => m.key === f.run.machine)) continue
    const terminal = f.state === 'running' ? f.terminal : asked?.is === 'there' ? asked.terminal!.address : undefined
    // Settled or started meanwhile (the machine takes its time to answer): left as it is now.
    await changeRun(store, f.run, terminal ? { terminal, state: 'running' } : { state: 'ended', endedBy: f.state as 'exit' | 'lost' }, () => !beingStarted(f.run))
  }
  const runs = await store.runs(), projects = await store.projects(), restarted: string[] = []
  for (const task of await store.tasks()) {
    const p = projects.find(x => x.key === task.project)
    const t = p ? await store.workflow(p.key).catch(() => null) : null
    const role = p && t ? agentNeeded(task, taskPlan(t, task, p)) : undefined
    const run = role && taskRun(runs, task, role)
    // A run still starting has no terminal yet: there (until staleStarts above ends it).
    const there = !!run && run.state !== 'ended' && ((!run.terminal && !away.has(run.id)) || terminals.some(x => x.address === run.terminal && x.state !== 'finished'))
    const worker = taskWorker(runs, task)
    const { watch, due } = watchAgent(watches.get(task.id), !!role && !there && !!worker, now)
    if (!watch) {
      watches.delete(task.id)
      // Its agent is back (or not needed): the watchdog's status goes.
      // A hold the mechanic set (it cannot follow the task) is the mechanic's to clear.
      if (task.held && task.state === 'working' && !task.reviewWait && !isReadHold(task.held))
        await store.updateTask(task.id, x => (x.state === 'working' && x.held === task.held && !x.reviewWait ? { ...x, held: undefined } : null))
      continue
    }
    watches.set(task.id, watch)
    if (!due) continue
    const fail = async (why: string, counts = true) => {
      const r = counts ? watchFailed(watch, now) : { watch: { ...watch, since: now }, wake: false }
      watches.set(task.id, r.watch)
      const fresh = (await store.task(task.id))!
      const woke = r.wake ? await wake(fresh, showIds(projects, `${task.id} (${task.title}): its ${role} is not running and could not be started again twice: ${why}. \`wherdr pm resume ${task.id}\` starts it once that is fixed.`)) : []
      const said = woke.length ? ` Woke ${woke.join(' and ')}.` : ''
      if (fresh.state === 'working' && (fresh.held !== why || said)) await store.logTask({ ...fresh, held: why }, 'engine', `its ${role} is not running: ${why}.${said}`)
    }
    const machineWhy = machineWait(deps, p!, (run || worker)!.machine)
    if (machineWhy) { await fail(machineWhy); continue }
    // Never a second agent beside one that is there, or not known to be gone.
    if (run && !run.gone && (run.state !== 'ended' || run.endedBy === 'lost')) {
      if (away.has(run.id) || beingStarted(run)) continue
      const own = await askRun(deps, run)
      if (own.is === 'unread' || lostToRestart(own.terminal)) continue
      // A stop, handoff or replacement while the machine answered wins.
      const fresh = await store.task(task.id)
      if (!fresh || fresh.state !== task.state || fresh.run !== task.run || fresh.step?.since !== task.step?.since || beingStarted(run)) continue
      const current = taskRun(await store.runs(), fresh, run.role)
      if (!current || current.id !== run.id || current.state !== run.state || current.terminal !== run.terminal || current.endedBy !== run.endedBy) continue
      if (agentIn(own, run)) {
        if (run.state === 'ended' || run.terminal !== own.terminal!.address)
          await changeRun(store, run, { terminal: own.terminal!.address, state: 'running', endedBy: undefined }, () => !beingStarted(run))
        continue
      }
    }
    if (role === 'reviewer') {
      await restartReview(deps, task.id, 'engine', 'its reviewer was not running: started again')
      watches.set(task.id, { ...watch, since: now })
      restarted.push(task.id)
      continue
    }
    if (run && run.state !== 'ended' && !(await changeRun(store, run, { state: 'ended', endedBy: 'exit' }, () => !beingStarted(run)))) continue
    let hold: string | undefined
    const started = await reviveWorker(deps, task.id, 'its agent was not running', undefined, (h) => { hold = h }, AGENTLESS_WHY, worker!.program === 'omp' ? agentlessText(worker!.instructions) : undefined)
      .then(x => x ?? null, (e: Error) => (e instanceof HerdrError && e.code === 'busy' ? undefined : e))
    // Started another way meanwhile: looked at again on the next pass.
    if (started === undefined) continue
    // No room on its machine: a wait, not a failure.
    if (hold) { await fail(hold, false); continue }
    if (started instanceof Error) { await fail(started.message); continue }
    if (started?.state === 'working') { watches.set(task.id, { ...watch, since: now }); restarted.push(task.id); continue }
    // Refused: the task waits with why (its status), the user's or the coordinator's.
    await fail(started?.waiting?.split('\n')[0] || 'the start was refused')
  }
  return restarted
}
