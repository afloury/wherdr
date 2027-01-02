import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { advanceTick } from '../server/utils/pmAdvance'
import { noteReach, REACH } from '../server/utils/pmIncidents'
import { reconcileRuns, startTask, type PmLaunchDeps } from '../server/utils/pmLaunch'
import { sweepOrphans } from '../server/utils/pmProcs'
import { resumeInterrupted, wakeIncidents } from '../server/utils/pmRecovery'
import { createPmStore } from '../server/utils/pmStore'
import { watchAgents } from '../server/utils/pmWatchdog'
import { github } from '../shared/pm/examples'
import { AGENTLESS_MS } from '../shared/pm/watchdog'
import { interrupted } from '../shared/pm/recovery'
import { KILL_SCRIPT, PROCS_SCRIPT } from '../shared/pm/procs'
import { initialState } from '../shared/pm/steps'
import type { Run } from '../shared/pm/run'

// A remote machine whose link is slow right after wherdr restarts: herdr-core lists it
// `connected` with no terminal (hub), while its own herdr-core still has them all (own).
const AT = github.taskTypes.simple!.steps.findIndex(s => s.holder === 'worker') // no worker is launched at another's step
const HOUR = 3_600_000, ROOT = '/h/.wherdr/pm/worktrees'
interface Term { address: string, state: string, labels: Record<string, string>, pid?: number, [k: string]: unknown }
let dir = '', store: ReturnType<typeof createPmStore>
let hub: Term[], own: Term[] | (() => Term[] | undefined), uptime: number | undefined, link: { state: string, since_ms?: number }, procs: string
let kills: string[], starts: number, check: 'online' | 'offline'

const call = async (method: string, p: Record<string, unknown>) => {
  if (method === 'terminal.list') return { terminals: hub.map(t => ({ ...t, address: `b/${t.address}` })), machines: [{ name: 'b', ...link }] }
  if (method === 'terminal.run') { starts++; return { address: 'b/t99' } }
  if (method === 'terminal.get') throw new Error('unavailable')
  if (method === 'machine.list') return { machines: [{ name: 'b', id: 'core-b', session: 's', state: 'connected' }] }
  if (method !== 'machine.exec') return {}
  const argv = p.argv as string[], script = argv[2]!
  const out = (s: string) => ({ code: 0, stdout: Buffer.from(s).toString('base64') })
  if (script === KILL_SCRIPT) { kills.push(...argv.slice(4)); return out('') }
  if (script === PROCS_SCRIPT) return out(procs)
  if (script.includes('connect "$@"')) {
    const terminals = typeof own === 'function' ? own() : own
    if (!terminals) return { code: null, timed_out: true }
    return out([{ core: { id: 'core-b' } }, { uptime_ms: uptime }, { terminals }].map((result, i) => JSON.stringify({ id: i + 1, result })).join('\n'))
  }
  return out(script.includes('$HOME') ? '/h' : '')
}
const deps = () => ({ store, call, graceMs: 0, confirmMs: 0, launchWatchMs: 0, quotas: async () => null, machines: () => [{ key: '', local: true, label: 'host' }, { key: 'b', local: false, status: check, label: 'b' }] }) as unknown as PmLaunchDeps
const proc = (pid: number, ppid: number, task?: string) => `p${pid}\nP${ppid}\ng${pid}\nt60\ncnode${task ? `\ne${ROOT}/${task}/.wherdr-tmp` : ''}`
const run = async (id = 'r1') => (await store.runs()).find(r => r.id === id)!
const task = async () => (await store.task('CO-1'))!

beforeEach(async () => {
  REACH.clear()
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-presence-'))
  store = createPmStore(dir)
  check = 'online', kills = [], starts = 0, hub = [], uptime = 10 * HOUR, link = { state: 'connected' }
  await store.setEnabled(true)
  await store.saveTemplate(github)
  await store.addProject({ key: 'CO', machine: 'b', path: '/src', template: 'github' }, async (_m, p) => p)
  const t = await store.addTask({ project: 'CO', title: 'Fix', type: 'simple' })
  const since = Date.now() - HOUR
  await store.saveTask({ ...t, state: 'working', run: 'r1', step: { ...initialState(), at: AT, started: true, since, told: since } })
  await store.saveRun({ id: 'r1', task: 'CO-1', role: 'worker', program: 'claude', model: 'sonnet', machine: 'b', worktree: `${ROOT}/CO-1`, branch: 'task/CO-1', instructions: '/h/i.md', terminal: 'b/t1', attempt: 1, state: 'running', startedAt: since } as Run)
  own = [{ address: 't1', state: 'live', pid: 100, status: { state: 'working' }, labels: { 'wherdr.install': await store.install(), 'wherdr.run': 'r1', 'wherdr.task': 'CO-1', 'wherdr.role': 'worker' } }]
  procs = [proc(1, 0), proc(50, 1), proc(100, 50, 'CO-1'), proc(101, 100, 'CO-1')].join('\n')
})
afterEach(() => fs.rm(dir, { recursive: true, force: true }))

const untouched = async () => {
  expect(await store.incidents()).toEqual([])
  expect(await run()).toMatchObject({ state: 'running', terminal: 'b/t1' })
  expect(await task()).toMatchObject({ state: 'working', run: 'r1' })
  expect({ kills, starts }).toEqual({ kills: [], starts: 0 })
}

describe('a machine listed connected with no terminal', () => {
  it('wherdr restarts, twice: its live agents keep their runs, none is killed, started or reported', async () => {
    for (let i = 0; i < 2; i++) {
      await reconcileRuns(deps())
      await sweepOrphans(deps())
      await advanceTick(deps())
      await resumeInterrupted(deps())
      await watchAgents(deps(), async () => [])
      await sweepOrphans(deps())
    }
    await untouched()
  })

  it('its own herdr-core does not answer, or only just started: not known, so nothing is done', async () => {
    const live = own as Term[]
    for (const [answer, up] of [[() => undefined, 10 * HOUR], [[] as Term[], 5000]] as const) {
      own = answer as typeof own, uptime = up
      await reconcileRuns(deps())
      await advanceTick(deps())
      await sweepOrphans(deps())
      await untouched()
    }
    own = live
  })

  it('not found once, there on the next read: not gone', async () => {
    const live = own as Term[]
    let reads = 0
    own = () => (reads++ ? live : [])
    await reconcileRuns(deps())
    expect(reads).toBe(2)
    await untouched()
  })

  it('a true restart is still found, with when its herdr-core started, and waits for the engine\'s resume', async () => {
    own = [], uptime = 60_000
    await reconcileRuns(deps())
    expect(await store.incidents()).toMatchObject([{ cause: 'restart', runs: ['r1'], evidence: [expect.stringContaining('herdr-core on b started at')] }])
    expect(await run()).toMatchObject({ state: 'ended', endedBy: 'lost' })
    expect(await task()).toMatchObject({ state: 'waiting', recovery: { waits: true } })
  })

  it('gone for good on a core that did not restart: said as unknown, never as a restart', async () => {
    own = []
    await advanceTick(deps())
    expect(await store.incidents()).toMatchObject([{ cause: 'unknown' }])
  })

  it('a short outage is held; one lasting over half an hour is reported', async () => {
    link = { state: 'disconnected' }
    own = () => undefined
    noteReach({ machines: [{ name: 'b', ...link }] }, Date.now() - 5 * 60_000)
    await reconcileRuns(deps())
    await untouched()
    REACH.clear()
    noteReach({ machines: [{ name: 'b', ...link }] }, Date.now() - HOUR)
    await reconcileRuns(deps())
    expect(await store.incidents()).toMatchObject([{ cause: 'offline' }])
  })
})

describe('an agent already taken for gone', () => {
  // As the false incidents left them: the run ended, the task waiting, the agent alive.
  const falseIncident = async () => {
    const [i] = await store.addIncidents([{ at: Date.now(), machine: 'b', label: 'b', cause: 'restart', evidence: [], tasks: ['CO-1'], runs: ['r1'] }])
    await store.saveRun({ ...(await run()), state: 'ended', endedBy: 'lost' })
    await store.saveTask(interrupted(await task(), i!, Date.now()).task)
    return i!
  }

  it('the sweep after the next restart leaves it, and still ends a true leftover', async () => {
    await falseIncident()
    procs += `\n${proc(200, 1, 'CO-9')}\n${proc(102, 100, 'CO-8')}`
    await sweepOrphans(deps())
    expect(kills).toEqual(['200']) // 102 runs under the live terminal, whatever its mark
    own = () => undefined
    await sweepOrphans(deps())
    expect(kills).toEqual(['200'])
  })

  it('it is taken back, its incident closes and wakes nobody; no second one starts meanwhile', async () => {
    const { id } = await falseIncident()
    await expect(startTask(deps(), 'CO-1', { by: 'user' })).rejects.toThrow('still running')
    await advanceTick(deps())
    const { busy } = await resumeInterrupted(deps())
    expect(await wakeIncidents(deps(), busy)).toEqual([])
    expect(await store.incidents()).toMatchObject([{ id, back: ['r1'] }])
    expect(await run()).toMatchObject({ state: 'running', terminal: 'b/t1' })
    expect(await task()).toMatchObject({ state: 'working', run: 'r1' })
    expect((await task()).log!.map(e => e.text).join('\n')).toContain(`incident ${id} closed: its worker was there all along`)
    expect(starts).toBe(0)
  })

  it('its machine does not answer: no second one starts, by itself or by hand', async () => {
    await falseIncident()
    own = () => undefined
    await advanceTick(deps())
    await resumeInterrupted(deps())
    await expect(startTask(deps(), 'CO-1', { by: 'user' })).rejects.toThrow('Could not confirm')
    expect(starts).toBe(0)
  })
})

describe('one read, or one fact missing, is no proof', () => {
  const lostRun = async (id = 'r1') => store.saveRun({ ...(await run(id)), state: 'ended', endedBy: 'lost' })
  const incident = async (cause: 'restart' | 'offline', runs = ['r1']) => {
    const [i] = await store.addIncidents([{ at: Date.now(), machine: 'b', label: 'b', cause, evidence: [], tasks: ['CO-1'], runs }])
    for (const id of runs) await lostRun(id)
    await store.saveTask(interrupted(await task(), i!, Date.now()).task)
    return i!
  }
  const other = { address: 't7', state: 'live', pid: 900, labels: {} }
  // What the first read misses, the next one has.
  const secondRead = () => { const live = own as Term[]; let n = 0; own = () => (n++ ? live : [other]) }

  it('the sweep asks again before it kills: an agent only the second read lists stays; one absent from both goes', async () => {
    await incident('restart')
    secondRead()
    await sweepOrphans(deps())
    expect(kills).toEqual([])
    own = [other]
    await sweepOrphans(deps())
    expect(kills.sort()).toEqual(['100', '101'])
  })

  it('a herdr-core that does not say since when it runs proves no absence', async () => {
    own = [], uptime = undefined
    await reconcileRuns(deps())
    await sweepOrphans(deps())
    await untouched()
  })

  it.each([
    ['a launcher herdr-core cannot name', { argv: ['node', '/opt/cli.js'] }, 'running'],
    ['nothing said of its program', null, 'running'],
    ['its launch line still at its setup', { argv: ['sh', '-c', 'setup; exec claude'] }, 'running'],
    ['the plain shell that replaced it', { argv: ['-bash'] }, 'ended'],
  ])('the watchdog and a live terminal the hub leaves out: %s', async (_, foreground, state) => {
    own = [{ ...(own as Term[])[0]!, status: null, foreground }]
    const now = Date.now()
    hub = own
    await watchAgents(deps(), async () => [], now) // no watch left from another test
    hub = []
    await watchAgents(deps(), async () => [], now)
    await watchAgents(deps(), async () => [], now + AGENTLESS_MS + 1)
    expect((await run()).state).toBe(state)
  })

  it('a start by hand asks again before it takes a lost worker for gone', async () => {
    await incident('restart')
    secondRead()
    await expect(startTask(deps(), 'CO-1', { by: 'user' })).rejects.toThrow('still running')
    expect(starts).toBe(0)
  })

  it('a start never confirmed waits for its machine, and is found by its label alone', async () => {
    await store.saveRun({ ...(await run()), state: 'starting', terminal: undefined })
    link = { state: 'disconnected' }
    await watchAgents(deps(), async () => [])
    expect((await run()).state).toBe('starting')
    // Taken for lost before this fix, with no address.
    await store.saveTask({ ...(await task()), state: 'waiting', waiting: 'x' })
    await lostRun()
    link = { state: 'connected' }
    await expect(startTask(deps(), 'CO-1', { by: 'user' })).rejects.toThrow('still running')
    expect(starts).toBe(0)
  })

  it('a worker and a reviewer both back: both are taken back, and the incident wakes nobody', async () => {
    const mine = (own as Term[])[0]!
    await store.saveRun({ ...(await run()), id: 'r2', role: 'reviewer', terminal: 'b/t2' })
    await store.saveTask({ ...(await task()), run: 'r2' })
    own = [mine, { ...mine, address: 't2', pid: 300, labels: { ...mine.labels, 'wherdr.run': 'r2', 'wherdr.role': 'reviewer' } }]
    await incident('offline', ['r1', 'r2'])
    hub = own
    await advanceTick(deps())
    const { busy } = await resumeInterrupted(deps())
    expect(await wakeIncidents(deps(), busy)).toEqual([])
    expect([...(await store.incidents())[0]!.back ?? []].sort()).toEqual(['r1', 'r2'])
    expect([(await run()).state, (await run('r2')).state]).toEqual(['running', 'running'])
    expect(await task()).toMatchObject({ state: 'working', run: 'r2' })
  })

  it.each(['no answer', 'unknown uptime'])('a restart not checked yet (%s): no wake or adoption until verified', async (missing) => {
    await incident('restart')
    const live = own as Term[]
    hub = live
    if (missing === 'no answer') own = () => undefined
    else uptime = undefined
    await advanceTick(deps())
    const first = await resumeInterrupted(deps())
    expect(await wakeIncidents(deps(), first.busy)).toEqual([])
    expect(await run()).toMatchObject({ state: 'ended', endedBy: 'lost' })
    expect((await store.incidents())[0]!.back).toBeUndefined()
    own = live, uptime = 10 * HOUR
    await advanceTick(deps())
    const next = await resumeInterrupted(deps())
    expect(await wakeIncidents(deps(), next.busy)).toEqual([])
    expect(await store.incidents()).toMatchObject([{ back: ['r1'] }])
    expect(await task()).toMatchObject({ state: 'working', run: 'r1' })
  })

  // Run the same sequence as an engine tick, including the decision to wake.
  const tick = async () => { await advanceTick(deps()); const { busy } = await resumeInterrupted(deps()); return wakeIncidents(deps(), busy) }

  it.each(['online', 'offline'] as const)('reconnected with only the reviewer listed, the worker unread (machine check: %s): the wake waits, then both are back', async (status) => {
    const mine = (own as Term[])[0]!
    await store.saveRun({ ...(await run()), id: 'r2', role: 'reviewer', terminal: 'b/t2' })
    await store.saveTask({ ...(await task()), run: 'r2' })
    const both = [mine, { ...mine, address: 't2', pid: 300, labels: { ...mine.labels, 'wherdr.run': 'r2', 'wherdr.role': 'reviewer' } }]
    await incident('offline', ['r1', 'r2'])
    hub = [both[1]!], own = () => undefined, check = status
    expect(await tick()).toEqual([])
    // Its line drops again before the worker was read.
    hub = [], link = { state: 'disconnected' }
    expect(await tick()).toEqual([])
    hub = both, own = both, check = 'online', link = { state: 'connected' }
    expect(await tick()).toEqual([])
    expect([...(await store.incidents())[0]!.back ?? []].sort()).toEqual(['r1', 'r2'])
    expect(await store.wakes()).toEqual([])
  })

  it('herdr-core still says disconnected, the reviewer read on its own machine, the worker\'s second read lost: the wake waits', async () => {
    const mine = (own as Term[])[0]!
    await store.saveRun({ ...(await run()), id: 'r2', role: 'reviewer', terminal: 'b/t2' })
    await store.saveTask({ ...(await task()), run: 'r2' })
    const both = [mine, { ...mine, address: 't2', pid: 300, labels: { ...mine.labels, 'wherdr.run': 'r2', 'wherdr.role': 'reviewer' } }]
    await incident('offline', ['r1', 'r2'])
    let reads = 0
    hub = [], link = { state: 'disconnected' }, own = () => (reads++ ? undefined : [both[1]!])
    expect(await tick()).toEqual([])
    expect(reads).toBe(2)
    expect((await store.incidents())[0]!.back).toEqual(['r2'])
    hub = both, own = both, link = { state: 'connected' }
    expect(await tick()).toEqual([])
    expect([...(await store.incidents())[0]!.back ?? []].sort()).toEqual(['r1', 'r2'])
    expect(await store.wakes()).toEqual([])
  })

  it('a restart not checked yet waits whatever the machine check says; a machine really away is still told', async () => {
    await incident('restart')
    const live = own as Term[]
    hub = live, check = 'offline'
    expect(await tick()).toEqual([])
    check = 'online'
    expect(await tick()).toEqual([])
    expect(await store.incidents()).toMatchObject([{ back: ['r1'] }])
    expect(await store.wakes()).toEqual([])
    hub = [], own = () => undefined, link = { state: 'disconnected' }, check = 'offline'
    const away = await incident('offline')
    expect(await tick()).toEqual([away.id])
  })
})
