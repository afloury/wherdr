import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CoreError } from '../server/utils/core'
import { advanceTick } from '../server/utils/pmAdvance'
import { heldRuns, machineFacts, type IncidentDeps } from '../server/utils/pmIncidents'
import { reconcileRuns, startTask } from '../server/utils/pmLaunch'
import { sweepOrphans } from '../server/utils/pmProcs'
import { interruptTask, resumeInterrupted } from '../server/utils/pmRecovery'
import { createPmStore } from '../server/utils/pmStore'
import { watchAgents } from '../server/utils/pmWatchdog'
import { diagnose, isOpen } from '../shared/pm/incident'
import { incidentReasons } from '../shared/pm/incidentWake'
import { KILL_SCRIPT, PROCS_SCRIPT } from '../shared/pm/procs'
import { KEPT_WAIT_MS } from '../shared/pm/programResume'
import { AGENTLESS_MS } from '../shared/pm/watchdog'
import type { Template } from '../shared/pm/workflow'

const NOW = Date.parse('2026-01-10T12:00:00Z')
const deps = (status: 'online' | 'offline') => ({
  call: async () => ({}),
  machines: () => [{ key: 'b', label: 'host-b', local: false, status, error: status === 'offline' ? 'ssh: connection timed out' : null }],
}) as unknown as IncidentDeps

describe('machineFacts: a machine wherdr cannot reach', () => {
  it('terminal not found while the ssh check failed: offline, not unknown', async () => {
    const list = { terminals: [], machines: [{ name: 'host-b', state: 'connected' }] }
    const gone = [{ run: { id: '1', task: 'WEB-1', role: 'worker', program: 'claude', machine: 'b', startedAt: NOW - 3_600_000 } }]
    const [i] = diagnose(gone, await machineFacts(deps('offline'), list, NOW), () => null, NOW)
    expect(i).toMatchObject({ cause: 'offline', label: 'host-b' })
    expect(i!.evidence[0]).toMatch(/connection timed out/)
  })
})

describe('heldRuns (WHR-863)', () => {
  const run = { id: 'r1', task: 'WEB-1', role: 'worker', program: 'claude', machine: 'b', startedAt: Date.now() - 3_600_000, terminal: 'host-b/t1' }
  it('a terminal missing once, then listed again after the grace: held, no incident', async () => {
    const lists = [{ terminals: [{ address: 'host-b/t1', state: 'running', labels: { 'wherdr.run': 'r1' } }] }]
    const d = { ...deps('online'), graceMs: 0, call: async (m: string) => (m === 'terminal.list' ? lists.shift() : { code: 0, stdout: '' }),
      store: { install: async () => 'i', task: async () => null } } as unknown as IncidentDeps
    expect([...await heldRuns(d, [run] as never, { terminals: [] })]).toEqual(['r1'])
  })
})

// A remote can be listed as connected without its terminals. Its own core answers independently.
describe('a machine whose agents are not listed', () => {
  let dir = ''
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-unlisted-')) })
  afterEach(() => fs.rm(dir, { recursive: true, force: true }))
  const flow = { id: 'flow', prefs: { agent: 'claude', model: 'sonnet' }, taskTypes: { simple: { steps: [{ id: 'todo', column: 'To do' }, { id: 'work', column: 'Working', holder: 'worker', ends: 'report' }, { id: 'done', column: 'Done' }] } } } as Template

  async function setup() {
    const store = createPmStore(dir)
    await store.setEnabled(true)
    await store.saveTemplate(flow)
    await store.addProject({ key: 'WEB', machine: 'b', path: '/home/user/web', template: 'flow' }, async (_m, p) => p)
    const terms = new Map<string, Record<string, unknown>>()
    const env = { unlisted: [] as string[], stalled: false, core: 'core-b', starts: 0, killed: [] as string[], missRead: 0, onMiss: undefined as (() => Promise<void>) | undefined }
    const out = (text: string) => ({ code: 0, stdout: Buffer.from(text).toString('base64') })
    const call = async (method: string, p: Record<string, unknown>) => {
      const t = terms.get(String(p.terminal))
      if (method === 'machine.exec') {
        const [, , script, , ...args] = p.argv as string[]
        if (script === KILL_SCRIPT) { env.killed.push(...args); return out('') }
        if (script === PROCS_SCRIPT) return out(['WEB-1', 'WEB-2'].map((id, i) => `p${100 + i}\nP1\ng${100 + i}\nt01:00\nx0\ncnode\ne/home/user/.wherdr/pm/worktrees/${id}/.wherdr-tmp`).join('\n'))
        if (script!.includes('" connect "')) {
          if (env.missRead && --env.missRead === 0) { await env.onMiss?.(); return out('') }
          const terminals = env.core === 'core-b' ? [...terms.values()].map(x => ({ ...x, address: String(x.address).split('/')[1] })) : []
          return out(env.stalled ? '' : [{ core: { id: env.core } }, { uptime_ms: 6 * 86_400_000 }, { terminals }].map((result, i) => JSON.stringify({ id: i + 1, result })).join('\n'))
        }
        return out(script!.includes('command -v') ? 'claude' : script!.includes('$HOME') ? '/home/user' : '')
      }
      if (method === 'terminal.run') { const address = `host-b/t${++env.starts}`; terms.set(address, { address, state: 'live', labels: p.labels, foreground: { argv: ['claude'] } }); return { address } }
      if (method === 'terminal.kill') { env.killed.push(String(p.terminal)); terms.delete(String(p.terminal)) }
      if (method === 'machine.list') return { machines: [{ name: 'host-b', id: 'core-b', state: 'connected' }] }
      if (method === 'terminal.list') return { terminals: [...terms.values()].filter(x => !env.unlisted.includes(String(x.address))), machines: [{ name: 'host-b', state: 'connected' }] }
      if (method === 'terminal.get') {
        if (env.stalled) throw new CoreError('timeout', 'herdr-core did not respond in time')
        if (!t) throw new CoreError('not_found', 'no terminal')
        return t
      }
      return {}
    }
    const d = { call, store, machines: () => [{ key: 'b', label: 'host-b', local: false, status: 'online' }], launchWatchMs: 0, graceMs: 0, confirmMs: 0 } as unknown as IncidentDeps
    for (const title of ['One', 'Two']) await startTask(d, (await store.addTask({ project: 'WEB', title, type: 'simple' })).id)
    // Long started: past an agent's first seconds.
    for (const r of await store.runs()) await store.saveRun({ ...r, startedAt: Date.now() - 3_600_000 })
    // wherdr's start, then the engine's passes and the watchdog's, and the periodic sweep.
    const engine = async () => {
      await reconcileRuns(d)
      await advanceTick(d)
      await resumeInterrupted(d)
      for (const later of [0, AGENTLESS_MS]) await watchAgents(d, async () => [], Date.now() + later)
      await sweepOrphans(d)
    }
    return { store, terms, env, d, engine }
  }

  it.each([
    ['none listed after a reconnect, each still there when asked for', ['host-b/t1', 'host-b/t2'], false],
    ['none listed and no answer in time, the same herdr-core start', ['host-b/t1', 'host-b/t2'], true],
    ['a partial list', ['host-b/t2'], false],
  ])('%s: no incident, nothing killed, nothing started', async (_what, unlisted, stalled) => {
    const { store, env, engine } = await setup()
    Object.assign(env, { unlisted, stalled })
    await engine()
    expect(await store.incidents()).toEqual([])
    expect([env.killed, env.starts]).toEqual([[], 2])
    expect((await store.runs()).map(r => r.state)).toEqual(['running', 'running'])
  })

  it.each([
    ['none listed, no answer', ['host-b/t1', 'host-b/t2'], { stalled: true }],
    ['a partial list, no answer', ['host-b/t1'], { stalled: true }],
    ['a partial list, another herdr-core answering there', ['host-b/t1'], { core: 'other' }],
  ])('a start never confirmed, %s: not lost, nothing killed; adopted once its machine answers', async (_what, unlisted, down) => {
    const { store, env, engine } = await setup()
    const task = (await store.task('WEB-1'))!, one = async () => (await store.runs()).find(r => r.id === task.run)!
    await store.saveRun({ ...await one(), terminal: undefined, state: 'starting' })
    Object.assign(env, { unlisted }, down)
    await engine()
    expect((await one()).state).toBe('starting')
    Object.assign(env, { stalled: false, core: 'core-b' })
    await engine()
    expect(await one()).toMatchObject({ state: 'running', terminal: 'host-b/t1' })
    expect([env.killed, env.starts]).toEqual([[], 2])
  })

  async function lostWorker(cause: 'offline' | 'unreachable' | 'unknown' | 'restart', argv: string[]) {
    const fixture = await setup()
    const { store, terms, d } = fixture
    const task = (await store.task('WEB-1'))!, run = (await store.runs()).find(r => r.id === task.run)!
    const [incident] = await store.addIncidents([{ at: Date.now(), machine: 'b', label: 'host-b', cause, evidence: [], tasks: [task.id], runs: [run.id] }])
    await store.saveRun({ ...run, state: 'ended', endedBy: 'lost' })
    await interruptTask(d, task, incident!)
    terms.get(run.terminal!)!.foreground = { argv }
    return { ...fixture, run }
  }

  const shells = [{ argv: ['/bin/bash'] }, { argv: ['/bin/zsh', '-l'] }]
  describe.each(shells)('fallback shell $argv', ({ argv }) => {
    it.each(['offline', 'unreachable', 'unknown', 'restart'] as const)('after %s: replaced once, never taken back', async (cause) => {
      const { store, d, env, run } = await lostWorker(cause, argv)
      expect((await resumeInterrupted(d)).resumed).toEqual([run.task])
      expect((await resumeInterrupted(d)).resumed).toEqual([])
      expect([env.killed, env.starts]).toEqual([[run.terminal], 3])
      const task = (await store.task(run.task))!
      expect(task.state).toBe('working')
      expect(task.run).not.toBe(run.id)
      expect((await store.runs()).find(r => r.id === task.run)).toMatchObject({ state: 'running', terminal: 'host-b/t3' })
      expect((await store.incidents())[0]!.back ?? []).not.toContain(run.id)
    })

    it('does not block a manual start after a lost worker', async () => {
      const { d, env, run } = await lostWorker('unknown', argv)
      const task = await startTask(d, run.task, { by: 'user' })
      expect(task.state).toBe('working')
      expect(task.run).not.toBe(run.id)
      expect(env.starts).toBe(3)
    })
  })

  it('an unknown launcher with arguments is neither taken back nor killed, even after the grace', async () => {
    const { store, d, env, run } = await lostWorker('unknown', ['/opt/bin/launcher', '--prepare'])
    const now = Date.now()
    for (const at of [now, now + KEPT_WAIT_MS + 1]) {
      expect((await resumeInterrupted(d, at)).resumed).toEqual([])
      expect(await store.task(run.task)).toMatchObject({ state: 'waiting', run: run.id, recovery: { waits: true } })
      expect((await store.runs()).find(r => r.id === run.id)).toMatchObject({ state: 'ended', endedBy: 'lost' })
      expect([env.killed, env.starts]).toEqual([[], 2])
    }
  })

  it('an agent really gone: its incident, then resumed in the same pass', async () => {
    const { store, terms, env, engine } = await setup()
    terms.delete('host-b/t1')
    await engine()
    expect(await store.incidents()).toMatchObject([{ cause: 'unknown', tasks: ['WEB-1'], evidence: [expect.stringContaining('terminal not found')] }])
    expect(env.starts).toBe(3)
    expect((await store.task('WEB-1'))!.log!.map(l => l.text).join('\n')).toContain('resumed after incident')
  })

  it.each([1, 2, 3, 4])('a lost worker resumes exactly once after own-core read %i goes unanswered', async (read) => {
    const { store, terms, env, d } = await setup()
    terms.delete('host-b/t1')
    await reconcileRuns(d)
    const lost = (await store.task('WEB-1'))!
    env.missRead = read
    expect((await resumeInterrupted(d)).resumed).toEqual([])
    expect(env.starts).toBe(2)
    expect((await store.task(lost.id))!.recovery).toEqual(lost.recovery)
    expect((await resumeInterrupted(d)).resumed).toEqual([lost.id])
    expect((await resumeInterrupted(d)).resumed).toEqual([])
    const resumed = (await store.task(lost.id))!
    expect(resumed.state).toBe('working')
    expect(resumed.run).not.toBe(lost.run)
    expect(env.starts).toBe(3)
  })

  it('an unanswered launch check does not retry over a new user wait', async () => {
    const { store, terms, env, d } = await setup()
    terms.delete('host-b/t1')
    await reconcileRuns(d)
    env.missRead = 4
    env.onMiss = async () => {
      await store.updateTask('WEB-1', t => ({ ...t, waiting: 'Needs an answer', waitKind: 'question' }))
    }
    await resumeInterrupted(d)
    await resumeInterrupted(d)
    const task = (await store.task('WEB-1'))!
    expect(task).toMatchObject({ state: 'waiting', waiting: 'Needs an answer', waitKind: 'question' })
    expect(task.recovery?.waits).toBeUndefined()
    expect(env.starts).toBe(2)
  })

  it('a worker kept under the same run id gets a fresh incident on a later loss', async () => {
    const { store, terms, d } = await setup()
    const run = (await store.runs()).find(r => r.task === 'WEB-1')!
    const [old] = await store.addIncidents([{ at: Date.now(), machine: 'b', label: 'host-b', cause: 'restart', evidence: [], tasks: [run.task], runs: [run.id] }])
    await store.saveRun({ ...run, recoveredIncident: old!.id })
    terms.delete('host-b/t1')
    await reconcileRuns(d)
    const [, next] = await store.incidents()
    expect(next).toMatchObject({ cause: 'unknown', runs: [run.id] })
    expect((await store.task(run.task))!.recovery?.incident).toBe(next!.id)
  })

  it.each([['listed again', []], ['still not listed, live when asked for', ['host-b/t1']]])('taken for lost by mistake: nothing killed or started while its machine does not answer, then (%s) taken back and the incident closed', async (_what, unlisted) => {
    const { store, env, d } = await setup()
    const task = (await store.task('WEB-1'))!, one = (await store.runs()).find(r => r.id === task.run)
    const [i] = await store.addIncidents([{ at: Date.now(), machine: 'b', label: 'host-b', cause: 'unknown', evidence: [], tasks: ['WEB-1'], runs: [one!.id] }])
    await store.saveRun({ ...one!, state: 'ended', endedBy: 'lost' })
    await interruptTask(d, task, i!)
    Object.assign(env, { unlisted: ['host-b/t1', 'host-b/t2'], stalled: true })
    await resumeInterrupted(d)
    await sweepOrphans(d)
    expect([env.killed, env.starts]).toEqual([[], 2])

    Object.assign(env, { unlisted, stalled: false })
    await advanceTick(d)
    await resumeInterrupted(d)
    expect(await store.task('WEB-1')).toMatchObject({ state: 'working', run: one!.id })
    expect((await store.runs()).find(r => r.id === one!.id)).toMatchObject({ state: 'running', terminal: 'host-b/t1' })
    const closed = (await store.incidents())[0]!, tasks = await store.tasks()
    expect(isOpen(closed, tasks)).toBe(false)
    expect(closed.evidence.join()).toContain('WEB-1 worker: still there after all')
    expect(incidentReasons(closed, tasks).join('\n')).toContain('Never stopped (their agents were there all along): WEB-1.')
    expect(env.starts).toBe(2)
  })
})
