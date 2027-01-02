// One look per machine and minute: it raises the running runs' memory peaks
// (pmPeaks.ts) and, with Show memory and CPU usage on coordinators on, also keeps
// what each coordinator and its tasks' agents take there (shared/pm/usage.ts).
// Only the optional history is saved (pmUsageHistory.ts).
import { PEAK_SCRIPT } from '../../shared/pm/peaks'
import { MAIN } from '../../shared/pm/coordinator'
import { CPU_WINDOW_MS, USAGE_SCRIPT, attribute, byLine, coresOf, cpuSince, lookTimes, parseLook, usageTotal, type CpuSpan, type LookProc, type LookTimes, type UsageApart, type UsageDetail, type UsageLine } from '../../shared/pm/usage'
import { usageHistoryDays } from '../../shared/pm/usageHistory'
import { coordinatorKey, handledBy } from '../../shared/pm/workspace'
import type { Task } from '../../shared/pm/run'
import { HerdrError } from './herdr'
import { readSettings } from './settings'
import { exec, runOn, type PmLaunchDeps } from './pmLaunch'
import { raisePeaks } from './pmPeaks'
import type { PmStore } from './pmStore'
import type { UsageRecorder } from './pmUsageHistory'

// A machine online whose look fails keeps its figures this long.
const STALE_MS = 3 * 60_000

interface Terminal { address: string, pid?: number, state?: string, cwd?: string }
type Line = Omit<UsageLine, 'offline' | 'seen' | 'title' | 'cores'> & { project: string }
// The processor seconds of a line (lineId) between two looks; secs missing: not known.
interface Use { project: string, id: string, secs?: number }
// One machine, its sessions together. at: its last good look; times: its
// processes' then; spans: what its lines used between its looks of the last
// CPU_WINDOW_MS, an ended one's too; gone: no agent there any more, kept for them.
interface Look { at?: number, times?: LookTimes, spans?: { from: number, to: number, uses: Use[] }[], gone?: true, offline: boolean, lines: Line[], apart: (UsageApart & { project: string })[] }
const looks = new Map<string, Look>()
export const forgetUsage = () => looks.clear()

const lineId = (l: Line) => `${l.project} ${l.task ?? ''} ${l.role ?? ''}`

export async function sampleUsage(deps: PmLaunchDeps, now = Date.now(), settings: typeof readSettings = readSettings, history?: Pick<UsageRecorder, 'tick' | 'record'>) {
  const { store } = deps
  const set = await settings(), days = usageHistoryDays(set)
  history?.tick(now, days)
  if (!(await store.enabled())) return forgetUsage()
  const shown = set.coordinatorUsage === '1'
  if (!shown) forgetUsage()
  const machines = deps.machines()
  const hostOf = (key: string) => machines.find(m => m.key === key)?.baseKey ?? key
  const labelOf = (key: string) => machines.find(m => m.key === key)?.label ?? key
  // herdr-core's terminals, and the machines it is connected to; null: it did not answer.
  const list = shown ? await deps.call<{ terminals: Terminal[], machines?: { name: string, state: string }[] }>('terminal.list', { all: true }, 8000).catch(() => null) : null
  const reached = (host: string) => machines.find(m => (m.baseKey ?? m.key) === host
    && (m.local || (m.status === 'online' && (!list?.machines || list.machines.some(x => x.name === m.label && x.state === 'connected')))))
  const runs = await store.runs(), live = runs.filter(r => r.state !== 'ended')
  // The script's output on a machine, its runs' peaks raised; undefined: it could not be run.
  const look = async (host: string, script: string) => {
    const m = reached(host)
    const r = m && await exec(deps, runOn(deps, { machine: m.key }), script, [], undefined, 20).catch(() => null)
    if (r?.code !== 0) return undefined
    await raisePeaks(store, live.filter(x => x.worktree && hostOf(x.machine) === host), r.out)
    return r.out
  }
  if (!shown) {
    await Promise.all([...new Set(live.filter(r => r.worktree).map(r => hostOf(r.machine)))].map(host => look(host, PEAK_SCRIPT)))
    return
  }

  const [tasks, projects, records] = [await store.tasks(), await store.projects(), await store.coordinators()]
  const taskBy = new Map(tasks.map(t => [t.id, t]))
  const running = new Map(list?.terminals.filter(t => t.state !== 'finished').map(t => [t.address, t]))
  // Each agent on record, on its terminal's machine. On an offline one, a
  // coordinator whose terminal was seen ended before (rested) is not there.
  const agents = [
    ...records.flatMap((c) => {
      const p = c.project !== MAIN && coordinatorKey(c.project, projects) === c.project ? projects.find(x => x.key === c.project) : undefined
      if (!p || !c.terminal) return []
      const label = c.terminal.slice(0, Math.max(0, c.terminal.lastIndexOf('/')))
      const key = machines.find(m => (m.local ? !label : m.label === label))?.key ?? p.machine
      return [{ host: hostOf(key), terminal: c.terminal, folder: undefined, ended: c.rested?.terminal === c.terminal, line: { project: p.key, machine: labelOf(key) } as Line }]
    }),
    ...live.flatMap((r) => {
      const task = taskBy.get(r.task)
      return r.terminal && task ? [{ host: hostOf(r.machine), terminal: r.terminal, folder: r.worktree, ended: false, line: { project: task.project, task: r.task, role: r.role, machine: labelOf(r.machine) } as Line }] : []
    }),
  ].filter(a => running.has(a.terminal) || (!reached(a.host) && !a.ended))
  const hosts = new Set([...live.filter(r => r.worktree).map(r => hostOf(r.machine)), ...agents.map(a => a.host)])
  // Without the list, which agents run is not known: the figures age as they are.
  if (list) for (const [host, l] of looks) {
    if (hosts.has(host)) continue
    if (!l.offline && l.spans?.length && now - l.at! < CPU_WINDOW_MS) looks.set(host, { ...l, gone: true, lines: [], apart: [] })
    else looks.delete(host)
  }

  // Each machine is published as it answers: a slow one holds back no other.
  await Promise.all([...hosts].map(async (host) => {
    const out = await look(host, USAGE_SCRIPT)
    if (!list) return
    const here = agents.filter(a => a.host === host), prev = looks.get(host), offline = !reached(host)
    const procs = out && !offline ? parseLook(out) : []
    if (!procs.length) {
      const before = new Map(prev?.lines.map(l => [lineId(l), l.mb]))
      const lines = [...here.map(a => ({ ...a.line, mb: before.get(lineId(a.line)) })), ...(prev?.lines.filter(l => l.task && !l.role) ?? [])]
      looks.set(host, { ...prev, gone: undefined, offline, lines, apart: prev?.apart ?? [] })
      return
    }
    const trees = new Map<string, Task>()
    for (const r of runs) {
      const task = taskBy.get(r.task)
      if (r.worktree && task && hostOf(r.machine) === host) trees.set(r.worktree, task)
    }
    const { mine, left, apart } = attribute(procs, here.map((a) => {
      const { pid = 0, cwd = '' } = running.get(a.terminal)!
      return { pid, term: a.terminal.slice(a.terminal.lastIndexOf('/') + 1), folder: a.folder ?? cwd }
    }), [...trees.keys()])
    // Past the window (a machine that slept), its last look says nothing of now.
    const last = prev?.at !== undefined && now - prev.at <= CPU_WINDOW_MS ? prev.times : undefined
    const since = last && cpuSince(last, procs), uses: Use[] = []
    const measured = (line: Line, own: LookProc[]): Line => {
      const secs = own.map(p => since?.get(p.pid))
      uses.push({ project: line.project, id: lineId(line), secs: secs.includes(undefined) ? undefined : secs.reduce<number>((s, x) => s + x!, 0) })
      return { ...line, mb: Math.round(own.reduce((s, p) => s + p.kb, 0) / 1024) }
    }
    const lines = [
      ...here.map((a, i) => measured(a.line, mine[i]!)),
      ...[...trees.values()].flatMap((t, i) => (left[i]!.length ? [measured({ project: t.project, task: t.id, machine: labelOf(host) }, left[i]!)] : [])),
    ]
    if (days && history) {
      const ms = last && now - prev!.at! <= STALE_MS ? now - prev!.at! : undefined
      history.record(now, lines.map((l, i) => ({ id: l.task ?? l.project, machine: l.machine, mb: l.mb!, secs: uses[i]!.secs })), ms)
    }
    looks.set(host, {
      at: now,
      times: lookTimes(procs, last),
      spans: last ? [...prev!.spans!.filter(s => s.to > now - CPU_WINDOW_MS), { from: prev!.at!, to: now, uses }] : [],
      offline,
      lines,
      apart: apart.map(({ agent, proc }) => ({ project: here[agent]!.line.project, name: proc.comm.split('/').pop()!, machine: labelOf(host), mb: proc.kb / 1024 })),
    })
  }))
}

// What these lines used between the looks of their machines, without the times
// where one of them is not known.
function spansOf(from: Look[], mine: (u: Use) => boolean): CpuSpan[] {
  const all = from.flatMap(({ spans = [] }) => (spans.some(s => s.uses.some(mine)) ? spans : [])).map(s => ({ ...s, uses: s.uses.filter(mine) }))
  const blind = all.filter(s => s.uses.some(u => u.secs === undefined))
  return all.filter(s => !blind.some(b => b.from < s.to && s.from < b.to)).map(({ uses, ...s }) => ({ ...s, secs: uses.reduce((n, u) => n + u.secs!, 0) }))
}

// What the agents of these projects take now. The total's cores come from all
// that was used in the window, not from the lines: an ended agent has none.
function seen(keys: string[], now: number) {
  const lines: UsageLine[] = [], apart = new Map<string, UsageApart>(), read: Look[] = []
  for (const look of looks.values()) {
    const { at, offline, lines: all, apart: own } = look
    const fresh = !offline && at !== undefined && now - at <= STALE_MS
    if (fresh || look.gone) read.push(look)
    for (const { project, mb, ...l } of all) {
      const id = lineId({ project, ...l })
      if (keys.includes(project)) lines.push({ ...l, ...(offline ? { offline: true as const, seen: at } : fresh ? { mb, cores: coresOf(spansOf([look], u => u.id === id), at) } : {}) })
    }
    // One line per command and machine.
    if (fresh) for (const { project, ...a } of own) {
      const id = `${a.machine} ${a.name}`
      if (keys.includes(project)) apart.set(id, { ...a, mb: a.mb + (apart.get(id)?.mb ?? 0) })
    }
  }
  return { total: usageTotal(lines, coresOf(spansOf(read, u => keys.includes(u.project)), Math.max(...read.map(l => l.at!)))), lines, apart: [...apart.values()] }
}

// Their total (a workspace's row: its members' too).
export const usageOf = (keys: string[], now = Date.now()) => seen(keys, now).total

// The list behind a coordinator's figure.
export async function usageDetail(store: PmStore, key: string, now = Date.now()): Promise<UsageDetail> {
  const projects = await store.projects(), held = handledBy(key, projects).map(p => p.key)
  if (!held.length) throw new HerdrError('not_found', 'Unknown project')
  const titles = new Map((await store.tasks()).map(t => [t.id, t.title])), { total, lines, apart } = seen(held, now)
  return { total, lines: lines.sort(byLine).map(l => (l.task ? { ...l, title: titles.get(l.task) } : l)), apart }
}
