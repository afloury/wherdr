// Crash recovery (shared/pm/recovery.ts): a task whose agent an incident took
// waits for the engine; every minute, once its cause is gone and its machine
// has room (placement, the account's pace), the engine resumes it through
// startTask (one agent per task), the tasks before it first, one per machine
// and tick. Claude and omp take their conversation up again (--resume); else a
// new agent reads its instructions with a handover note.
import { randomUUID } from 'node:crypto'
import { MAIN } from '../../shared/pm/coordinator'
import { enqueue } from '../../shared/pm/wakes'
import { incidentReasons, toTell } from '../../shared/pm/incidentWake'
import { showIds } from '../../shared/pm/projectKey'
import { coordinatorKey } from '../../shared/pm/workspace'
import { isOpen, recovering, type Incident } from '../../shared/pm/incident'
import { causeGone, interrupted, interruptedWhy, loginRestartText, resumeOrder, resumeText } from '../../shared/pm/recovery'
import { handoverText } from '../../shared/pm/stop'
import { takesUp } from '../../shared/pm/park'
import type { Run, Task } from '../../shared/pm/run'
import { taskRun, taskWorker } from '../../shared/pm/attempts'
import { machineOn } from './coreCreate'
import { HerdrError } from './herdr'
import { hearsWakes } from './pmCoordinatorRest'
import { limitOf, readAccounts, type CoreList, type CoreTerminal, type IncidentDeps } from './pmIncidents'
import { agentIn, askRuns, coreReader, presenceIn, type Presence } from './pmPresence'
import { beingStarted, exec, startTask, WorkerUnread, type PmLaunchDeps } from './pmLaunch'
import { killTerminal } from './pmProcs'
import { keptSession, lostNote } from './pmSession'
import { paceOf, placeFor } from './pmPlace'
import { forgetMemory } from './pmMemory'
import { keptHolds, resumedByCore, type KeptTerminal } from '../../shared/pm/programResume'
import { LABEL } from '../../shared/pm/run'
import { programRuns } from '../../shared/coreInventory'
import { load } from './pmStop'

// The task's agent gone with this incident: it waits for the engine's resume,
// or, the same cause again right after one, for the coordinators (told in the incident's wake).
const notAgain = (i: Incident) => `not resumed again: the same cause right after a resume; the coordinators are told in incident ${i.id}'s wake`
export async function interruptTask(deps: PmLaunchDeps, task: Task, i: Incident, now = Date.now()): Promise<Task> {
  const r = interrupted(task, i, now)
  if (!r.escalate) return deps.store.saveTask(r.task)
  return deps.store.logTask(r.task, 'engine', notAgain(i))
}
// The same on the task as it is at the write, only while `still` holds.
export const interruptIf = (deps: PmLaunchDeps, task: Task, i: Incident, still: (t: Task) => boolean, now = Date.now()) =>
  deps.store.updateTask(task.id, t => (still(t) ? interrupted(t, i, now).task : null), interrupted(task, i, now).escalate ? { by: 'engine', text: notAgain(i) } : undefined)

// Never take back or kill a terminal another run owns.
const claimed = (t: CoreTerminal, run: Run, runs: Run[]) =>
  (t.labels?.[LABEL.task] && t.labels[LABEL.task] !== run.task)
  || (t.labels?.[LABEL.role] && t.labels[LABEL.role] !== run.role)
  || runs.some(other => other.id !== run.id && other.state !== 'ended' && other.terminal === t.address)

const interruptedBy = (t: Task, run: Run, i: Incident) =>
  t.run === run.id && t.recovery?.run === run.id && t.recovery.incident === i.id && !t.stopped && !t.step?.done
  && !t.waitKind && (t.state === 'waiting' || (t.state === 'todo' && !!t.held))

// An incident can take both roles. Take each live agent back, but only its current
// holder can put the task back to work. A kept terminal after a real restart is
// resumeInterrupted's. Share the reads with it so neither a wake nor a second
// start can get ahead of an unanswered check.
interface Again { pending: Set<string>, seen: Map<string, Presence>, live?: CoreTerminal[] | null }
async function foundAgain(deps: PmLaunchDeps, now: number): Promise<Again> {
  const { store } = deps, runs = await store.runs(), tasks = await store.tasks()
  const found: { i: Incident, run: Run }[] = []
  // Only an untold incident or a possible start needs proof of absence.
  const proof = new Map<string, Run>(), once = new Map<string, Run>()
  // A kept worker can span several incidents. Only the latest can still be corrected.
  const latest = new Map<string, Incident>()
  for (const i of await store.incidents()) for (const id of i.runs) latest.set(id, i)
  for (const run of runs) {
    const i = latest.get(run.id)
    if (!i || !['unknown', 'offline', 'unreachable', 'restart'].includes(i.cause)) continue
    if (i.back?.includes(run.id) || run.recoveredIncident === i.id || run.gone) continue
    const task = tasks.find(t => t.id === run.task)
    if (!task || task.step?.done || task.stopped) continue
    if (run.state === 'ended' && (run.endedBy !== 'lost' || !(interruptedBy(task, run, i)
      || (task.run !== run.id && taskRun(runs, task, run.role) === run)))) continue
    found.push({ i, run })
    const reads = i.told ? once : proof
    reads.set(run.id, run)
  }
  for (const t of resumeOrder(tasks)) {
    const r = t.recovery!, run = runs.find(x => x.id === r.run)
    if (run && (run.state !== 'ended' || run.endedBy === 'lost') && r.cause !== 'login') proof.set(run.id, run)
  }
  const pending = new Set<string>()
  if (!found.length && !proof.size) return { pending, seen: new Map() }
  const list = await installList(deps, await store.install()), live = list?.terminals ?? null
  const seen = await askRuns(deps, [...proof.values()])
  const own = coreReader(deps)
  for (const run of once.values()) if (!seen.has(run.id)) seen.set(run.id, presenceIn(await own(run.machine), run))
  const listing = (run: Run) => live?.find(t => t.labels?.[LABEL.run] === run.id && programRuns(t))
  // An outage is still worth telling while the machine is away. Once any of
  // its agents answers, even directly despite a disconnected link, wait for all.
  const reconnected = (i: Incident) => {
    const m = deps.machines().find(x => x.key === i.machine)
    return !!i.back?.length || found.some(f => f.i === i && (listing(f.run) || seen.get(f.run.id)!.is !== 'unread'))
      || (!!m && (m.local || (m.status !== 'offline' && !!list && !list.machines?.some(x => x.name === m.label && x.state !== 'connected'))))
  }
  for (const { i, run } of found) {
    const p = seen.get(run.id)!, listed = listing(run)
    // A restart is told from uninterrupted work only by when its herdr-core started.
    const known = p.is !== 'unread' && !(listed && p.is === 'gone') && !(i.cause === 'restart' && p.is === 'there' && p.startedAt === undefined)
    if (!known && (i.cause === 'restart' || !listed)) {
      if (deps.machines().some(m => m.key === run.machine) && (i.cause !== 'offline' || reconnected(i))) pending.add(i.id)
      continue
    }
    if (i.cause === 'restart' && !(p.startedAt !== undefined && p.startedAt <= run.startedAt)) continue
    const terminal = p.is === 'there' ? p.terminal : listed
    if (!terminal || !agentIn({ is: 'there', terminal }, run)) continue
    const task = await store.task(run.task), current = await store.runs()
    if (!task || task.stopped || task.step?.done || taskRun(current, task, run.role)?.id !== run.id) continue
    if (claimed(terminal, run, current)) { pending.add(i.id); continue }
    const mine = interruptedBy(task, run, i)
    if (run.state === 'ended') {
      if (task.run === run.id && !mine) continue
      const taken = await store.updateRun(run.id, r => r.state === 'ended' && r.endedBy === 'lost' && !r.gone
        ? { ...r, terminal: terminal.address, state: 'running', endedBy: undefined } : null)
      if (taken?.state !== 'running') continue
    } else if (!current.some(r => r.id === run.id && r.state !== 'ended')) continue
    await store.incidentBack(i.id, run.id, `${run.task} ${run.role}: still there after all, its terminal is live at ${new Date(now).toISOString()}`)
    await store.updateTask(run.task, x => mine && interruptedBy(x, run, i)
      ? { ...x, state: 'working', waiting: undefined, held: undefined, recovery: undefined } : x,
    { by: 'engine', text: `incident ${i.id} closed: its ${run.role} was there all along, not started again` })
  }
  return { pending, seen, live }
}

// Programs whose credentials file wherdr knows (CREDENTIALS below): only their
// renewal can be seen, so only they get a login incident.
const LOGIN_PROGRAMS = ['claude', 'codex']

// A running agent on its login prompt: the open login incident of its
// machine and program takes it (one notice for them all), else a new one.
// false: no incident (the program has no known credentials file, so its renewal
// would never be seen: the task waits for the user like any prompt, and goes on
// when they answer).
export async function loginExpired(deps: PmLaunchDeps, task: Task, run: Run, now = Date.now()) {
  if (!LOGIN_PROGRAMS.includes(run.program)) return false
  const { store } = deps
  const tasks = await store.tasks()
  let i = (await store.incidents()).find(x => x.cause === 'login' && x.machine === run.machine && x.program === run.program && !x.renewed && isOpen(x, tasks))
  const label = deps.machines().find(m => m.key === run.machine)?.label ?? (run.machine || 'this machine')
  if (i) await store.linkIncident(i.id, task.id, run.id)
  else i = (await store.addIncidents([{ at: now, machine: run.machine, label, cause: 'login', program: run.program, evidence: [`${task.id} ${run.role}: its terminal shows the login prompt at ${new Date(now).toISOString()}`], tasks: [task.id], runs: [run.id] }]))[0]!
  const t = await interruptTask(deps, task, i, now)
  await store.logTask(t, 'engine', `incident ${i.id} on ${label}: ${run.program}'s login expired; restarted once the login is renewed`)
  return true
}

// The login renewed on the machine: its credentials file changed after the incident (mtime in seconds).
const CREDENTIALS = `case $1 in claude) f="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.credentials.json";; codex) f="\${CODEX_HOME:-$HOME/.codex}/auth.json";; *) exit 2;; esac
[ -f "$f" ] || exit 1; stat -c %Y "$f" 2>/dev/null || stat -f %m "$f"`
async function renewedAt(deps: PmLaunchDeps, i: Incident): Promise<number | undefined> {
  if (i.renewed) return i.renewed
  let on: string | undefined
  try { on = machineOn(deps, i.machine).on } catch { return }
  const r = await exec(deps, on, CREDENTIALS, [i.program ?? 'claude'], undefined, 10).catch(() => null)
  const at = r?.code === 0 ? Number(r.out) * 1000 : NaN
  if (!(at > i.at)) return
  await deps.store.renewIncident(i.id, at)
  return at
}

// One Incident wake per incident, once no resume of it is under way (busy):
// to the coordinator of each project it hit (a member's: its workspace's, once, with its members hit),
// and to the main one with them all; running ones only,
// or one a wake may start (hearsWakes: the setting On).
export async function wakeIncidents(deps: PmLaunchDeps, busy: Set<string>, now = Date.now()) {
  const { store } = deps
  const told = toTell(await store.incidents(), busy, now)
  if (!told.length) return []
  const tasks = await store.tasks(), projects = await store.projects()
  const projectOf = (id: string) => tasks.find(t => t.id === id)?.project
  for (const i of told) {
    // Each coordinator with the projects it handles that the incident hit (a member's: its workspace's).
    const hit = new Map<string, string[]>()
    for (const k of new Set(i.tasks.map(projectOf).filter((k): k is string => !!k))) {
      const key = coordinatorKey(k, projects)
      hit.set(key, [...hit.get(key) ?? [], k])
    }
    for (const [key, keys] of [...hit, [MAIN, undefined] as const]) {
      if (!(await someAsync(keys ?? [key], k => hearsWakes(store, key, k)))) continue
      const mine = keys ? { ...i, tasks: i.tasks.filter(id => keys.includes(projectOf(id)!)) } : i
      const reasons = showIds(projects, incidentReasons(mine, tasks))
      const about = keys && (keys.length > 1 || keys[0] !== key) ? { projects: keys } : {}
      await store.saveWakes([enqueue(await store.wakes(), key, reasons, now, randomUUID().replace(/-/g, '').slice(0, 8), false, { kind: 'incident', about: i.id, ...about })])
    }
  }
  await store.toldIncidents(told.map(i => i.id), now)
  return told.map(i => i.id)
}

async function someAsync<T>(xs: readonly T[], f: (x: T) => Promise<boolean>) {
  for (const x of xs) if (await f(x)) return true
  return false
}

// An unanswered query is not evidence that a kept terminal is gone.
const installList = (deps: IncidentDeps, install: string) =>
  deps.call<CoreList>('terminal.list', { all: true, labels: { [LABEL.install]: install } }, 8000).catch(() => null)

// When each kept terminal still lost to the restart was first seen (run id):
// in memory, a wherdr restart gives it its few minutes again (keptHolds).
const keptSince = new Map<string, number>()

export async function resumeInterrupted(deps: IncidentDeps, now = Date.now()) {
  const { store } = deps
  const again = await foundAgain(deps, now)
  const runs = await store.runs(), projects = await store.projects(), machines = new Set<string>(), resumed: string[] = []
  // Incidents with a resume under way this tick: their wake waits for the next one.
  const busy = new Set(again.pending)
  let accounts: Awaited<ReturnType<typeof readAccounts>> | undefined
  let incidents: Incident[] | undefined
  const renewals: Record<string, number | undefined> = {}
  let live = again.live, install: string | undefined
  for (const t of resumeOrder(await store.tasks())) {
    const r = t.recovery!
    const worker = taskWorker(runs, t)
    const p = projects.find(x => x.key === t.project)
    // Never started (its first start found the machine out of reach): it starts there once it is back.
    const machine = r.run ? worker?.machine : r.machine
    if ((r.run && !worker) || machine === undefined || !p) continue
    if (machines.has(machine)) { busy.add(r.incident); continue }
    let online = true
    try { machineOn(deps, machine) } catch { online = false }
    const limited = online && !!worker && r.cause === 'limit' && !!limitOf(accounts ??= await readAccounts(deps))(worker.program, machine, now)
    const login = r.cause === 'login' ? (incidents ??= await store.incidents()).find(i => i.id === r.incident) : undefined
    const renewed = login && online ? (renewals[login.id] ??= await renewedAt(deps, login)) : undefined
    if (again.pending.has(r.incident) || !causeGone(r, { online, limited, renewed })) continue
    // herdr-core resumed the worker itself (a kept terminal, OSC 7577): its terminal
    // is live again, the engine takes it back and starts no second one. Not a login:
    // that agent never left its terminal.
    let kept: KeptTerminal | undefined
    const taken = r.cause !== 'login' ? runs.find(x => x.id === r.run) : undefined
    if (taken === worker && worker?.state === 'ended') {
      install ??= await store.install()
      if (live === undefined) live = (await installList(deps, install))?.terminals ?? null
      if (!live) { busy.add(r.incident); continue }
      kept = resumedByCore(worker, live, install)
      if (!kept && worker.endedBy === 'lost') {
        const seen = again.seen.get(worker.id)
        if (!seen || seen.is === 'unread') { busy.add(r.incident); continue }
        if (seen.is === 'there') kept = seen.terminal
      }
      if (kept) {
        const current = await store.task(t.id), latest = await store.runs()
        if (!current || !recovering(current) || current.step?.done || current.run !== worker.id || current.recovery?.incident !== r.incident) continue
        const owner = taskWorker(latest, current)
        if (owner?.id !== worker.id || owner.state !== 'ended' || owner.gone || claimed(kept, worker, latest)) { busy.add(r.incident); continue }
      }
    } else if (taken && (taken.state !== 'ended' || taken.endedBy === 'lost')) {
      // A reviewer or an unended agent: nothing starts beside it.
      const seen = again.seen.get(taken.id)
      if (!seen || seen.is === 'unread' || agentIn(seen, taken) || (taken.state !== 'ended' && seen.is !== 'gone')) { busy.add(r.incident); continue }
    }
    const holds = kept && worker ? keptHolds(worker, kept, now - (keptSince.get(worker.id) ?? now)) : undefined
    // Not respawned yet: a start now would make a second worker beside the one it resumes.
    if (holds === 'wait') { keptSince.set(worker!.id, keptSince.get(worker!.id) ?? now); busy.add(r.incident); continue }
    if (worker) keptSince.delete(worker.id)
    // A plain shell where the worker was: it goes, and the worker starts again below.
    if (kept && holds === 'shell') await killTerminal(deps, kept.address).catch(() => {})
    const back = holds === 'agent' ? kept : undefined
    if (back && worker) {
      const takenBack = await store.updateRun(worker.id, x => x.state === 'ended' && x.endedBy === worker.endedBy && !x.gone
        ? { ...x, terminal: back.address, state: 'running', endedBy: undefined, recoveredIncident: r.incident } : null)
      if (takenBack?.recoveredIncident !== r.incident) continue
      const going = await store.updateTask(t.id, x => recovering(x) && x.run === worker.id && x.recovery?.incident === r.incident
        ? { ...x, state: 'working', waiting: undefined, held: undefined, recovery: { ...x.recovery, waits: undefined, resumedAt: now } } : null,
      { by: 'engine', text: `herdr-core resumed its worker after incident ${r.incident}: not started again` })
      if (!going) continue
      resumed.push(t.id)
      continue
    }
    // The agent still sits on its login prompt: it ends; a reviewer starts again as a reviewer.
    const stuck = login && runs.find(x => x.id === r.run)
    if (stuck?.role === 'reviewer') {
      // say: its new reviewer's first message tells it to go on (pmAdvance.ts reviewer).
      await store.saveTask({ ...t, state: 'working', waiting: undefined, recovery: { ...r, waits: undefined, resumedAt: now, say: true } })
      // Imported here: pmWatchdog imports the mechanic, which imports this file.
      await (await import('./pmWatchdog')).restartReview(deps, t.id, 'engine', `the login is renewed (incident ${r.incident}): its reviewer started again`)
        .catch(async (e: Error) => store.logTask((await store.task(t.id))!, 'engine', `could not restart its reviewer after incident ${r.incident}: ${e.message}`))
      busy.add(r.incident)
      resumed.push(t.id)
      continue
    }
    if (stuck && stuck.state !== 'ended') {
      if (stuck.terminal) await killTerminal(deps, stuck.terminal).catch(() => {})
      await store.saveRun({ ...stuck, state: 'ended', endedBy: 'exit' })
    }
    const placed = await placeFor(deps, t, { waits: (await paceOf(store, p, t, now)).waits })
    if ('hold' in placed) {
      if (t.held !== placed.hold) await store.updateTask(t.id, x => recovering(x) && x.run === t.run && x.recovery?.incident === r.incident
        ? { ...x, held: placed.hold } : null, { by: 'engine', text: `resumes once there is room: ${placed.hold}` })
      continue
    }
    machines.add(placed.machine)
    busy.add(r.incident)
    forgetMemory(placed.machine)
    // Not waiting any more: a failed start is the user's, never tried again in a loop.
    const fresh = await store.updateTask(t.id, x => recovering(x) && !x.step?.done && x.run === t.run && x.recovery?.incident === r.incident
      ? { ...x, held: undefined, recovery: { ...x.recovery, waits: undefined, resumedAt: now } } : null)
    if (!fresh) continue
    // A busy start can also mean the final presence check went unanswered.
    // Restore only our own claim, never a newer start, stop or user wait.
    const retryUnread = async () => {
      await store.updateTask(t.id, x => x.state === 'waiting' && !x.waitKind && !x.stopped && !x.step?.done
        && x.waiting === fresh.waiting && x.run === t.run && x.recovery?.incident === r.incident
        && x.recovery.run === r.run && x.recovery.resumedAt === now && !beingStarted({ task: t.id, role: 'worker' })
        ? { ...x, recovery: r } : null)
      return null
    }
    if (!r.run || !worker) {
      const res = await startTask(deps, t.id, { on: placed.machine }).catch((e: Error) => {
        if (e instanceof WorkerUnread) return retryUnread()
        return e instanceof HerdrError && e.code === 'busy' ? null : store.saveTask({ ...fresh, state: 'waiting', waiting: e.message })
      })
      if (!res) continue
      // Out of reach again: held by machineHold (its log says so).
      if (res.state !== 'working' && (res.recovery?.waits || res.machineWait)) continue
      await store.logTask((await store.task(t.id))!, 'engine', res.state === 'working' ? `started after incident ${r.incident}: ${r.label} is back` : `could not start after incident ${r.incident}: ${res.waiting ?? ''}`)
      resumed.push(t.id)
      continue
    }
    const { plan } = await load(deps, t.id)
    // After a login incident, one message sets it going again: the resumed conversation's first, else its handover's next step (as tell --fix).
    const said = r.cause === 'login' ? loginRestartText('worker') : undefined
    const kin = takesUp(worker.program) ? await keptSession(deps, worker) : {}
    const session = kin.session ? { session: kin.session, text: said ?? resumeText(r, worker.instructions), program: worker.program, agent: worker.agent, model: worker.model } : undefined
    const handover = handoverText({ ...fresh, stopped: { by: 'the engine', why: interruptedWhy(r), at: now } }, plan, worker.branch)
      + (said && !session ? `\nWhat to do now:\n\n${said}\n` : '')
    const res = await startTask(deps, t.id, { handover, ...(session ? { resume: session } : {}) }).catch(async (e: Error) => {
      if (e instanceof WorkerUnread) return retryUnread()
      // Started another way meanwhile (the user, the coordinator): nothing to do.
      if (e instanceof HerdrError && e.code === 'busy') return null
      // Its machine out of reach again: not a failed resume, it waits for the engine still (no wake).
      if (e instanceof HerdrError && (e.code === 'unreachable' || e.code === 'offline')) { await store.saveTask({ ...(await store.task(t.id))!, state: 'waiting', waiting: t.waiting, run: t.run, recovery: r }); return null }
      return store.saveTask({ ...(await store.task(t.id))!, state: 'waiting', waiting: e.message })
    })
    if (!res) continue
    // Not taken up when another agent started, or omp refused it: the start's own line says why.
    const took = !!session && (await store.runs()).find(x => x.id === res.run)?.session === session.session
    await store.logTask((await store.task(t.id))!, 'engine', res.state === 'working'
      ? `resumed after incident ${r.incident} (${r.cause})${took ? ', the worker\'s conversation taken up again' : ''}${lostNote(kin.lost)}${said ? `; told it: ${said}` : ''}`
      : `could not resume after incident ${r.incident}: ${res.waiting ?? ''}`)
    resumed.push(t.id)
  }
  return { resumed, busy }
}
