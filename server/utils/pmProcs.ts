// No process outlives its agent (shared/pm/procs.ts decides which): ending an
// agent kills its terminal's tree and process groups on its machine, and a
// sweep at start and every few minutes kills what agents of tasks with no live
// agent left (by the temp folder they inherit), one line in the task's log
// each time, and runs the CPU guard (hotTargets).
import { dirname } from 'node:path'
import { HOT, KILL_SCRIPT, PROCS_SCRIPT, ageText, groupTargets, hotProcs, hotTargets, orphanTargets, parseProcs, worktreesIn, type HotSeen } from '../../shared/pm/procs'
import { LABEL, taskPaths } from '../../shared/pm/run'
import { homeOf } from './coreCreate'
import { exec, runOn, type PmLaunchDeps } from './pmLaunch'
import { presenceIn, provenCore, type OwnCore } from './pmPresence'
import { wakeCoordinators } from './pmWakes'
import { pmDir } from './pmHome'

type Deps = Pick<PmLaunchDeps, 'call'>

// A terminal's machine (its address's) and the processes it started: its shell's
// tree and process groups (none when they could not be read).
export async function terminalProcs(deps: Deps, terminal: string) {
  const on = terminal.includes('/') ? terminal.split('/')[0] : undefined
  const pid = (await deps.call<{ pid?: number }>('terminal.get', { terminal }, 3000).catch(() => null))?.pid
  const ps = typeof pid === 'number' ? await exec(deps, on, PROCS_SCRIPT, [], undefined, 15).catch(() => null) : null
  return { on, pids: ps?.code === 0 ? groupTargets(parseProcs(ps.out), pid!) : [] }
}

// Ends a terminal and every process it started: its shell's pid read first
// (killing the terminal re-parents them), TERM then KILL after 3 s. Throws
// what terminal.kill throws, the processes killed all the same. keep: why the
// terminal must live on, told from its last answer before the kill; then, or
// without that answer, nothing is killed and it throws.
export async function killTerminal<T extends object>(deps: Deps, terminal: string, keep?: (t: T) => string | undefined) {
  const { on, pids } = await terminalProcs(deps, terminal)
  const why = keep?.(await deps.call<T>('terminal.get', { terminal }, 5000))
  if (why) throw new Error(why)
  try { await deps.call('terminal.kill', { terminal }, 15000) }
  finally { if (pids.length) await exec(deps, on, KILL_SCRIPT, pids.map(String), undefined, 15).catch(() => {}) }
}

// Leftover processes killed per machine since wherdr started (Settings › Machines).
const killed = new Map<string, number>()
export const leftoversKilled = (machine: string) => killed.get(machine) ?? 0
export const countKilled = (machine: string, n: number) => { killed.set(machine, leftoversKilled(machine) + n) }
const hotSeen = new Map<string, HotSeen>()
const plural = (n: number) => `${n} leftover process${n === 1 ? '' : 'es'}`

// Every machine a task ran on: the processes marked with the temp folder of a
// task that has no live agent (or is gone) go. A kill takes two reads of the
// machine's own core. A terminal live on either protects its tree, even when
// the run is missing or was taken for lost.
export async function sweepOrphans(deps: PmLaunchDeps, now = Date.now()) {
  const { store } = deps
  if (!(await store.enabled())) return
  for (const machine of new Set((await store.runs()).map(r => r.machine))) {
    let on: string | undefined
    try { on = runOn(deps, { machine }) } catch { continue }
    const home = await homeOf(deps, on).catch(() => '')
    if (!home) continue
    const root = dirname(taskPaths(home, 'x', undefined, pmDir()).worktree)
    const ps = await exec(deps, on, PROCS_SCRIPT, ['env', root], undefined, 30).catch(() => null)
    if (ps?.code !== 0) continue
    // Read after the processes: a run saved before its terminal starts is live by then.
    const runs = await store.runs()
    const live = new Set(runs.filter(r => r.state !== 'ended').map(r => r.task)), isLive = (id: string) => live.has(id)
    const procs = parseProcs(ps.out), keep = machine ? [] : [process.pid], trees = worktreesIn(ps.out)
    const hotNow = hotProcs(procs, root, keep)
    if (!hotNow.length) hotSeen.delete(machine)
    if (!hotNow.length && !orphanTargets(procs, root, isLive, keep, trees).length) continue
    const roots = new Set<number>()
    const lost = runs.filter(r => r.machine === machine && r.endedBy === 'lost' && !r.gone)
    let incomplete = false
    const spare = (own: OwnCore) => {
      for (const t of own.terminals) {
        if (t.state === 'finished') continue
        if (!t.pid) { incomplete = true; return true }
        roots.add(t.pid)
        if (t.labels?.[LABEL.task]) live.add(t.labels[LABEL.task]!)
      }
      for (const r of lost) if (presenceIn(own, r).is === 'there') live.add(r.task)
      return false
    }
    if (!(await provenCore(deps, machine, {}, spare)) || incomplete) continue
    for (const pid of roots) keep.push(...groupTargets(procs, pid))
    for (const r of await store.runs()) if (r.state !== 'ended') live.add(r.task)
    const gone = new Set<number>()
    const kill = async (id: string, pids: number[], what: string) => {
      if ((await exec(deps, on, KILL_SCRIPT, pids.map(String), undefined, 15).catch(() => null))?.code !== 0) return
      pids.forEach(p => gone.add(p))
      countKilled(machine, pids.length)
      const task = await store.task(id)
      if (task) await store.logTask(task, 'engine', what)
      else console.warn(`[pm] ${what} (removed task ${id})`)
    }
    for (const f of orphanTargets(procs, root, isLive, keep, trees))
      await kill(f.task, f.pids, `killed ${plural(f.pids.length)}, ${ageText(f.age)} old${f.cpu >= 10 ? `, ${Math.round(f.cpu)} % CPU` : ''}`)
    if (!hotNow.length) continue
    if (!hotSeen.has(machine)) hotSeen.set(machine, new Map())
    const seen = hotSeen.get(machine)!
    const hot = hotTargets(seen, hotNow.filter(h => !gone.has(h.proc.pid) && (isLive(h.task) || !keep.includes(h.proc.pid))), isLive, now)
    const facts = (h: (typeof hot.kill)[number]) => `${h.proc.comm.split('/').pop()} (pid ${h.proc.pid}) at ${Math.round(h.proc.cpu ?? 0)} % CPU for over ${HOT.ms / 60_000} min, ${ageText(h.proc.age)} old`
    for (const h of hot.kill) await kill(h.task, [h.proc.pid], `killed ${facts(h)}, after its agent ended`)
    for (const h of hot.tell) {
      const task = await store.task(h.task)
      // Told once a coordinator gets it: none now (autopilot off, out of hours), the next sweep tries again.
      if (task && (await wakeCoordinators(deps, task, `${h.task}: ${facts(h)}, in its folder on ${deps.machines().find(m => m.key === machine)?.label ?? 'its machine'}. Kill it if it is stuck.`, now)).length) seen.get(h.key)!.told = true
    }
  }
}
