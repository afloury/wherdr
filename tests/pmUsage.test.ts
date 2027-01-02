import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PEAK_SCRIPT, parsePeaks } from '../shared/pm/peaks'
import { USAGE_SCRIPT, coresOf, cpuSince, lookTimes, parseLook, type LookProc } from '../shared/pm/usage'
import { forgetUsage, sampleUsage, usageDetail, usageOf } from '../server/utils/pmUsage'
import type { PmLaunchDeps } from '../server/utils/pmLaunch'
import type { Project } from '../shared/pm/project'
import type { Run } from '../shared/pm/run'

const HOME = '/home/user'
const wt = (task: string) => `${HOME}/.wherdr/pm/worktrees/${task}`

// pid, ppid, pgid, MB, folder, then its command and the terminal and session it was started in.
type P = [number, number, number, number, string, string?, string?, string?]
const peaks = (procs: P[]) => [...procs.flatMap(p => [`p${p[0]}`, `r${p[3] * 2048}`]), ...procs.flatMap(p => [`p${p[0]}`, 'fcwd', `n${p[4]}`])].join('\n')
// The full look adds the parents, the groups and each one's share: half its RSS here.
const full = (procs: P[]) => [peaks(procs), ...procs.flatMap(p => [`p${p[0]}`, `P${p[1]}`, `g${p[2]}`, `c${p[5] ?? 'node'}`, ...(p[6] ? [`i${p[6]}`, `s${p[7] ?? 'main'}`] : []), ...(MARKS.has(p[0]) ? [`e${wt(MARKS.get(p[0])!)}/.wherdr-tmp`] : [])]), ...procs.flatMap(p => [`p${p[0]}`, `m${p[3] * 1024}`]), ...procs.flatMap(p => (cpu.has(p[0]) ? [`p${p[0]}`, 'S1', `u${cpu.get(p[0])}`, 'k0'] : []))].join('\n')
const cpu = new Map<number, number>() // its processor seconds, by pid, when the test gives some

const LINUX: P[] = [
  [10, 1, 10, 40, HOME], // herdr-core
  [20, 10, 20, 1000, HOME, 'claude', 't1'], // DEMO's coordinator
  [30, 10, 30, 500, wt('DEMO-2'), 'claude', 't2'], // DEMO-2's worker
  [31, 30, 31, 200, '/tmp'], // what it started, elsewhere
  [32, 1, 31, 50, '/tmp'], // its parent gone, still in that group
  [40, 10, 40, 300, wt('DEMO-2'), 'codex', 't3'], // its reviewer
  [60, 1, 60, 80, wt('DEMO-1')], // left running after its agent ended
  [61, 1, 60, 20, `${wt('DEMO-1')}/app (deleted)`], // with no mark to read, in its group
  [63, 1, 63, 110, HOME], // started by that agent too, working elsewhere
  [62, 1, 62, 70, wt('DEMO-10')], // no such task on record
  [70, 1, 70, 900, `${HOME}/project`], // the user's own editor
  [80, 10, 80, 1024, wt('DEMO-1'), 'zsh', 't6'], // a shell opened by hand in an ended task's worktree
  [81, 80, 81, 600, wt('DEMO-1'), 'claude', 't6'], // the agent started in it
  [82, 1, 82, 400, wt('DEMO-1'), 'vite', 't6'], // detached from it
  [83, 1, 83, 700, wt('DEMO-1'), 'claude'], // the same, outside herdr
  [90, 10, 90, 30, wt('DEMO-1')], // DEMO-1's own ended agent's terminal, still open
  [71, 1, 71, 60, `${wt('DEMO-2')}/app`, 'vite', 't3'], // detached, in the reviewer's folder
  [72, 1, 72, 90, HOME, '/usr/bin/builder', 't2'], // detached elsewhere: a shared daemon
  [73, 1, 73, 10, '/tmp', 'builder', 't1'],
  [74, 1, 74, 800, HOME, 'claude', 't2', 'other'], // the same id in another session
]
// The task whose agent started a process, where it can be read.
const MARKS = new Map([[30, 'DEMO-2'], [40, 'DEMO-2'], [71, 'DEMO-2'], [72, 'DEMO-2'], [60, 'DEMO-1'], [62, 'DEMO-10'], [63, 'DEMO-1'], [90, 'DEMO-1']])
const MAC: P[] = [[20, 1, 20, 700, wt('LIB-1')], [21, 20, 20, 50, HOME]]

const project = (key: string, more: Partial<Project> = {}) => ({ key, name: key, machine: '', path: `${HOME}/project`, ...more }) as Project
const PROJECTS = [project('DEMO'), project('WS', { kind: 'workspace', machine: 'laptop' }), project('LIB', { workspace: 'WS' })]
const run = (id: string, task: string, more: Partial<Run> = {}) => ({ id, task, role: 'worker', machine: '', worktree: wt(task), state: 'running', startedAt: 1, ...more }) as Run

function world() {
  const w = {
    runs: [
      run('r1', 'DEMO-1', { state: 'ended', terminal: 't9' }),
      run('r2', 'DEMO-2', { terminal: 't2' }),
      run('r3', 'DEMO-2', { role: 'reviewer', terminal: 't3' }),
      run('r5', 'LIB-1', { machine: 'laptop', terminal: 'laptop/t5' }),
    ],
    enabled: true, setting: '1' as string | undefined, laptop: 'online', linked: true, fails: false, listFails: false,
    far: undefined as { rested?: { terminal: string, at: number } } | undefined, // WS's coordinator, its terminal not listed
    scripts: [] as string[],
    exited: [] as number[], // of host-a's processes
    detail: (key: string, now: number) => usageDetail(deps.store, key, now),
    look: (now: number) => sampleUsage(deps, now, async () => (w.setting ? { coordinatorUsage: w.setting } : {})),
    deps: () => deps,
  }
  const store = {
    enabled: async () => w.enabled,
    runs: async () => w.runs,
    tasks: async () => ['DEMO-1', 'DEMO-2', 'LIB-1'].map(id => ({ id, project: id.split('-')[0], title: `title ${id}` })),
    projects: async () => PROJECTS,
    coordinators: async () => [{ project: 'DEMO', terminal: 't1' }, { project: '_main', terminal: 't8' }, ...(w.far ? [{ project: 'WS', terminal: 'laptop/t7', ...w.far }] : [])],
    updateRun: async (id: string, change: (r: Run) => Run | null) => { w.runs = w.runs.map(r => (r.id === id ? change(r) ?? r : r)) },
  }
  const call = async (method: string, params: { argv?: string[], on?: string }) => {
    if (method === 'terminal.list') {
      if (w.listFails) throw new Error('timeout')
      const far = w.laptop === 'online' && w.linked
      return {
        machines: [{ name: 'laptop', state: far ? 'connected' : 'connecting' }],
        terminals: [...[{ address: 't1', pid: 20, state: 'running' }, { address: 't2', pid: 30, state: 'running' }, { address: 't3', pid: 40, state: 'running' }, { address: 't9', pid: 90, state: 'running' }].filter(t => !w.exited.includes(t.pid)), ...(far ? [{ address: 'laptop/t5', pid: 20, state: 'running' }] : [])],
      }
    }
    const script = params.argv![2]
    w.scripts.push(`${script === USAGE_SCRIPT ? 'full' : script === PEAK_SCRIPT ? 'peaks' : script}@${params.on ?? 'host-a'}`)
    if (params.on && w.fails) return { code: 1, stdout: '' }
    return { code: 0, stdout: Buffer.from((script === PEAK_SCRIPT ? peaks : full)(params.on ? MAC : LINUX.filter(p => !w.exited.includes(p[0])))).toString('base64') }
  }
  const machines = () => [{ key: '', label: 'host-a', local: true, status: 'online' }, { key: 'laptop', label: 'laptop', local: false, status: w.laptop }]
  const deps = { store, machines, call } as unknown as PmLaunchDeps
  return w
}
const WS = ['WS', 'LIB']

beforeEach(() => { forgetUsage(); cpu.clear() })

it('reads the same peaks from the full look as from the peaks script', () => {
  const trees = [wt('DEMO-1'), wt('DEMO-2')]
  expect(parsePeaks(full(LINUX), trees)).toEqual(parsePeaks(peaks(LINUX), trees))
})

it('takes a process\'s share of the memory, else its RSS, and leaves out one gone before the second ps', () => {
  expect(parseLook('p7\nr4096\np8\nr2048\np9\nr512\np7\nP1\ng7\np8\nP1\ng8\np7\nm1024').map(p => [p.pid, p.kb])).toEqual([[7, 1024], [8, 2048]])
})

describe('the sampler', () => {
  it('records each good look once, without processor time across a gap, and ticks even when disabled', async () => {
    const w = world(), history = { tick: vi.fn(), record: vi.fn() }
    const look = (now: number) => sampleUsage(w.deps(), now, async () => ({ coordinatorUsage: w.setting, usageHistoryDays: '7' }), history)
    cpu.set(20, 10)
    await look(0)
    cpu.set(20, 40)
    w.fails = true
    await look(60_000)
    w.fails = false
    await look(240_000)
    w.setting = '0'
    await look(300_000)
    w.enabled = false
    await look(360_000)
    expect(history.tick.mock.calls).toEqual([[0, 7], [60_000, 7], [240_000, 7], [300_000, 0], [360_000, 0]])
    expect(history.record).toHaveBeenCalledTimes(5)
    expect(history.record).toHaveBeenCalledWith(60_000, [
      { id: 'DEMO', machine: 'host-a', mb: 1000, secs: 30 },
      { id: 'DEMO-2', machine: 'host-a', mb: 750, secs: undefined },
      { id: 'DEMO-2', machine: 'host-a', mb: 360, secs: undefined },
      { id: 'DEMO-1', machine: 'host-a', mb: 130, secs: undefined },
    ], 60_000)
    expect(history.record).toHaveBeenCalledWith(240_000, [expect.objectContaining({ id: 'LIB-1', machine: 'laptop', mb: 750 })], undefined)
  })

  it('counts each process once: agents with all they started, what a task left running, nothing of the user\'s', async () => {
    const w = world()
    expect(usageOf(['DEMO'], 0)).toBeUndefined()
    await w.look(1000)
    expect(usageOf(['DEMO'], 1000)).toEqual({ mb: 1000 + 750 + 360 + 130 })
    expect(usageOf(WS, 1000)).toEqual({ mb: 750 })
    // The running runs' peaks, as before: the RSS of what works in their worktree.
    expect(w.runs.map(r => r.peakMb)).toEqual([undefined, 1720, 1720, 1400])
  })

  it('lists each agent, what a task left running, and apart what runs on its own', async () => {
    const w = world(), on = { machine: 'host-a' }
    await w.look(1000)
    expect(await w.detail('DEMO', 1000)).toEqual({
      total: { mb: 2240 },
      lines: [
        { ...on, mb: 1000 },
        { ...on, task: 'DEMO-1', title: 'title DEMO-1', mb: 130 },
        { ...on, task: 'DEMO-2', title: 'title DEMO-2', role: 'worker', mb: 750 },
        { ...on, task: 'DEMO-2', title: 'title DEMO-2', role: 'reviewer', mb: 360 },
      ],
      apart: [{ ...on, name: 'builder', mb: 100 }],
    })
    w.laptop = 'offline'
    await w.look(61_000)
    expect((await w.detail('WS', 61_000)).lines).toEqual([{ machine: 'laptop', task: 'LIB-1', title: 'title LIB-1', role: 'worker', offline: true, seen: 1000 }])
    await expect(w.detail('NOPE', 61_000)).rejects.toThrow('Unknown project')
  })

  it('keeps the figure of a machine that fails for 3 minutes, then shows none until it answers', async () => {
    const w = world()
    await w.look(1000)
    w.fails = true
    await w.look(61_000)
    expect(usageOf(WS, 181_000)).toEqual({ mb: 750 })
    expect(usageOf(WS, 181_001)).toEqual({})
    expect(usageOf(['DEMO', ...WS], 181_001)).toEqual({ ...usageOf(['DEMO'], 181_001), stale: true })
    w.fails = false, w.listFails = true
    await w.look(241_000)
    expect(usageOf(WS, 241_000)).toEqual({})
    w.listFails = false
    await w.look(301_000)
    expect(usageOf(WS, 301_000)).toEqual({ mb: 750 })
  })

  it('names a machine that is offline, or that herdr-core is not connected to, and asks it nothing', async () => {
    for (const gone of [{ laptop: 'offline' }, { linked: false }]) {
      forgetUsage()
      const w = Object.assign(world(), gone)
      await w.look(1000)
      expect(w.scripts).toEqual(['full@host-a'])
      expect(usageOf(WS, 1000)).toEqual({ offline: ['laptop'] })
      expect(usageOf(['DEMO', ...WS], 1000)).toEqual({ mb: 2240, offline: ['laptop'] })
    }
  })

  it('names the offline machine of a coordinator not seen since the start, unless it had stopped', async () => {
    const w = world()
    w.runs = [], w.laptop = 'offline', w.far = {}
    await w.look(1000)
    expect(usageOf(WS, 1000)).toEqual({ offline: ['laptop'] })
    w.far = { rested: { terminal: 'laptop/t7', at: 1 } }
    await w.look(61_000)
    expect(usageOf(WS, 61_000)).toBeUndefined()
  })

  it('off (the default): only the peaks script, where runs are, and no figure', async () => {
    const w = world()
    await w.look(1000)
    w.setting = undefined, w.scripts = [], w.runs = w.runs.filter(r => !r.machine).map(({ peakMb: _, ...r }) => r)
    await w.look(61_000)
    expect(w.scripts).toEqual(['peaks@host-a'])
    expect(w.runs.map(r => r.peakMb)).toEqual([undefined, 1720, 1720])
    expect(usageOf(['DEMO'], 61_000)).toBeUndefined()
    w.enabled = false, w.scripts = []
    await w.look(121_000)
    expect(w.scripts).toEqual([])
  })
})

describe('processor use', () => {
  const p = (pid: number, ppid: number, own: number, reaped = 0, start = 'a') => ({ pid, ppid, pgid: pid, age: 0, comm: 'x', kb: 0, start, own, reaped }) as LookProc
  const used = (before: LookProc[], after: LookProc[]) => Object.fromEntries(cpuSince(lookTimes(before), after))

  it('counts a finished child once, whether the last look saw it or not', () => {
    // A compiler run between two looks: only its parent's children time shows it.
    expect(used([p(10, 1, 5)], [p(10, 1, 6, 30)])).toEqual({ 10: 31 })
    // 40 s of the child and its own child were seen already; the parent reaps 50.
    expect(used([p(10, 1, 5), p(11, 10, 30), p(12, 11, 10)], [p(10, 1, 5, 50)])).toEqual({ 10: 10 })
    // A child reaped by someone else never makes it negative.
    expect(used([p(10, 1, 5), p(11, 10, 30)], [p(10, 1, 7)])).toEqual({ 10: 2 })
  })

  it('takes a reused pid as a new process', () => {
    expect(used([p(10, 1, 100)], [p(10, 1, 3, 0, 'b')])).toEqual({ 10: 3 })
  })

  it('reads ps\'s times on macOS', () => {
    const at = (time: string) => parseLook(`p7\nP1\ncnode\np7\nSThuDec3114:00:002026\nu${time}`)[0]!.own
    expect([at('1:02.50'), at('1:02:03'), at('2-01:00:00')]).toEqual([62.5, 3723, 176_400])
  })

  it('averages the intervals of the last 5 minutes only', () => {
    const spans = [0, 1, 2, 3, 4, 5, 6, 7].map(m => ({ from: m * 60_000, to: (m + 1) * 60_000, secs: m < 3 ? 600 : 30 }))
    expect(coresOf(spans, 480_000)).toBe(0.5)
    // Half of the oldest minute, then a second machine read over the same time.
    expect(coresOf(spans.slice(0, 7), 450_000)).toBeCloseTo((300 + 4 * 30) / 270)
    expect(coresOf([...spans, { from: 420_000, to: 480_000, secs: 60 }], 480_000)).toBe(0.7)
    expect(coresOf(spans, 800_000)).toBeUndefined()
  })

  it('does not count a child\'s life before it could be read', () => {
    const { own: _o, reaped: _r, start: _s, ...blind } = p(11, 10, 0)
    // Running at the first look, then reaped: how much of it is new is not known.
    expect(used([p(10, 1, 5), blind], [p(10, 1, 6, 600)])).toEqual({ 10: undefined })
    // Begun since the last look: all of it is.
    const last = lookTimes([p(10, 1, 5), blind], lookTimes([p(10, 1, 5)]))
    expect(Object.fromEntries(cpuSince(last, [p(10, 1, 6, 30)]))).toEqual({ 10: 31 })
  })

  const WORKER = 30
  const idle = () => { for (const p of LINUX) cpu.set(p[0], 600) }

  it('shows nothing, not its whole life nor 0, for a process whose times were missing', async () => {
    const w = world(), worker = async (now: number) => (await w.detail('DEMO', now)).lines.find(l => l.role === 'worker')!.cores
    idle()
    await w.look(0)
    cpu.delete(WORKER)
    await w.look(60_000)
    expect(await worker(60_000)).toBeUndefined()
    expect(usageOf(['DEMO'], 60_000)).toEqual({ mb: 2240 })
    cpu.set(WORKER, 610)
    await w.look(120_000)
    expect(await worker(120_000)).toBeUndefined()
    cpu.set(WORKER, 616)
    await w.look(180_000)
    expect(await worker(180_000)).toBe(0.1)
    // Missing at the very first look, with others read.
    forgetUsage()
    cpu.delete(WORKER)
    await w.look(0)
    cpu.set(WORKER, 900)
    await w.look(60_000)
    expect(await worker(60_000)).toBeUndefined()
  })

  it('averages a coordinator\'s total over one window, and keeps what an ended agent used in it', async () => {
    const w = world(), at = (m: number) => usageOf(['DEMO'], m * 60_000)!.cores
    idle()
    for (const m of [0, 1, 2, 3, 4]) await w.look(m * 60_000)
    expect(at(4)).toBe(0)
    cpu.set(WORKER, 660)
    cpu.set(83, 900) // the user's own agent: not counted
    await w.look(300_000)
    expect(at(5)).toBe(0.2)
    w.exited = [30, 31, 32], w.runs = w.runs.map(r => (r.id === 'r2' ? { ...r, state: 'ended' } : r))
    await w.look(360_000)
    expect((await w.detail('DEMO', 360_000)).lines.some(l => l.role === 'worker')).toBe(false)
    expect(at(6)).toBe(0.2)
    for (const m of [7, 8, 9]) await w.look(m * 60_000)
    expect(at(9)).toBe(0.2)
    await w.look(600_000)
    expect(at(10)).toBe(0)
  })

  it('keeps it when the agent was the last one on its machine', async () => {
    const w = world(), at = (m: number) => usageOf(['DEMO', ...WS], m * 60_000)!.cores
    idle()
    cpu.set(21, 600)
    for (const m of [0, 1, 2, 3, 4]) await w.look(m * 60_000)
    cpu.set(21, 660)
    await w.look(300_000)
    expect(at(5)).toBe(0.2)
    w.runs = w.runs.filter(r => !r.machine)
    await w.look(360_000)
    expect(at(6)).toBe(0.2)
    for (const m of [7, 8, 9, 10]) await w.look(m * 60_000)
    expect(at(10)).toBe(0)
  })

  it('shows cores from the second look, and none for a machine that is not read', async () => {
    const w = world()
    for (const p of LINUX) cpu.set(p[0], 100)
    await w.look(0)
    expect(usageOf(['DEMO'], 0)).toEqual({ mb: 2240 })
    cpu.set(30, 130)
    cpu.set(31, 160)
    await w.look(60_000)
    const d = await w.detail('DEMO', 60_000)
    expect(d.lines.map(l => l.cores)).toEqual([0, 0, 1.5, 0])
    expect(d.total).toEqual({ mb: 2240, cores: 1.5 })
    cpu.set(30, 160)
    await w.look(120_000)
    expect(usageOf(['DEMO'], 120_000)!.cores).toBe(1)
    expect(usageOf(['DEMO'], 400_000)).toEqual({})
    // A machine that slept: its hours asleep are no part of the average.
    await w.look(8 * 3_600_000)
    expect(usageOf(['DEMO'], 8 * 3_600_000)).toEqual({ mb: 2240 })
  })
})
