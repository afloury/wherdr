import { beforeEach, describe, expect, it } from 'vitest'
import { PEAK_SCRIPT, parsePeaks } from '../shared/pm/peaks'
import { USAGE_SCRIPT, parseLook } from '../shared/pm/usage'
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
const full = (procs: P[]) => [peaks(procs), ...procs.flatMap(p => [`p${p[0]}`, `P${p[1]}`, `g${p[2]}`, `c${p[5] ?? 'node'}`, ...(p[6] ? [`i${p[6]}`, `s${p[7] ?? 'main'}`] : []), ...(MARKS.has(p[0]) ? [`e${wt(MARKS.get(p[0])!)}/.wherdr-tmp`] : [])]), ...procs.flatMap(p => [`p${p[0]}`, `m${p[3] * 1024}`])].join('\n')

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
    detail: (key: string, now: number) => usageDetail(deps.store, key, now),
    look: (now: number) => sampleUsage(deps, now, async () => (w.setting ? { coordinatorUsage: w.setting } : {})),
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
        terminals: [{ address: 't1', pid: 20, state: 'running' }, { address: 't2', pid: 30, state: 'running' }, { address: 't3', pid: 40, state: 'running' }, { address: 't9', pid: 90, state: 'running' }, ...(far ? [{ address: 'laptop/t5', pid: 20, state: 'running' }] : [])],
      }
    }
    const script = params.argv![2]
    w.scripts.push(`${script === USAGE_SCRIPT ? 'full' : script === PEAK_SCRIPT ? 'peaks' : script}@${params.on ?? 'host-a'}`)
    if (params.on && w.fails) return { code: 1, stdout: '' }
    return { code: 0, stdout: Buffer.from((script === PEAK_SCRIPT ? peaks : full)(params.on ? MAC : LINUX)).toString('base64') }
  }
  const machines = () => [{ key: '', label: 'host-a', local: true, status: 'online' }, { key: 'laptop', label: 'laptop', local: false, status: w.laptop }]
  const deps = { store, machines, call } as unknown as PmLaunchDeps
  return w
}
const WS = ['WS', 'LIB']

beforeEach(() => forgetUsage())

it('reads the same peaks from the full look as from the peaks script', () => {
  const trees = [wt('DEMO-1'), wt('DEMO-2')]
  expect(parsePeaks(full(LINUX), trees)).toEqual(parsePeaks(peaks(LINUX), trees))
})

it('takes a process\'s share of the memory, else its RSS, and leaves out one gone before the second ps', () => {
  expect(parseLook('p7\nr4096\np8\nr2048\np9\nr512\np7\nP1\ng7\np8\nP1\ng8\np7\nm1024').map(p => [p.pid, p.kb])).toEqual([[7, 1024], [8, 2048]])
})

describe('the sampler', () => {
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
