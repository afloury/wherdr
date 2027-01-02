import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPmStore } from '../server/utils/pmStore'
import { GEMINI_SCRIPT, holdStart, reconcileRuns, startTask, type PmLaunchDeps } from '../server/utils/pmLaunch'
import { stopTask } from '../server/utils/pmStop'
import { watchAgents } from '../server/utils/pmWatchdog'
import { CoreError } from '../server/utils/core'
import { LABEL, STARTING_MS, type Run } from '../shared/pm/run'
import type { Template } from '../shared/pm/workflow'

const template: Template = {
  id: 'vibe', prefs: { agent: 'claude', model: 'opus' },
  taskTypes: { simple: { steps: [{ id: 'todo' }, { id: 'work', holder: 'worker', ends: 'report' }] } },
  steps: {},
}
let dir = '', n = 0
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-overlap-')) })
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(dir, { recursive: true, force: true }) })
const b64 = (s: string) => Buffer.from(s).toString('base64')

// WEB-1 is started by each test; WEB-2's worker started an hour ago and its terminal is gone.
// Lists show only hooks.listed, never WEB-1's terminal, and its machine's own core says it has none.
async function setup(gemini = false) {
  const store = createPmStore(dir)
  await store.setEnabled(true)
  await store.saveTemplate(gemini ? { ...template, prefs: { agent: 'gemini', model: 'gemini-2.5-pro' } } : template)
  const machine = `ov${++n}`
  await store.addProject({ key: 'WEB', machine, path: '/home/u/web', template: 'vibe' }, async (_m, p) => p)
  await store.addTask({ project: 'WEB', title: 'New', type: 'simple' })
  await store.addTask({ project: 'WEB', title: 'Old', type: 'simple' })
  const hooks: { list?: () => Promise<void>, run?: () => Promise<void>, prepare?: () => Promise<void>, ask?: () => Promise<void>, listed?: unknown[] } = {}
  const launched: string[] = []
  const call = async (method: string, p: Record<string, unknown>) => {
    if (method === 'terminal.list') { const h = hooks.list; hooks.list = undefined; await h?.(); return { terminals: hooks.listed ?? [] } }
    if (method === 'machine.list') return { machines: [{ name: machine, id: 'core-1' }] }
    if (method === 'machine.exec') {
      const [, , script, , ...args] = p.argv as string[]
      if (script!.includes('" connect "')) {
        const ask = hooks.ask
        hooks.ask = undefined
        await ask?.()
        return { code: 0, stdout: b64('{"id":1,"result":{"core":{"id":"core-1"}}}\n{"id":2,"result":{"uptime_ms":7200000}}\n{"id":3,"result":{"terminals":[]}}') }
      }
      if (script!.includes('command -v')) return { code: 0, stdout: b64(args.filter(a => a === 'claude' || a === 'gemini').join('\n')) }
      if (script!.includes('printf %s "$HOME"')) return { code: 0, stdout: b64('/home/u') }
      if (script!.includes('df -Pk /tmp')) return { code: 0, stdout: b64('9000000') }
      if (script!.includes(GEMINI_SCRIPT)) await hooks.prepare?.()
      return { code: 0, stdout: '' }
    }
    if (method === 'terminal.run') { await hooks.run?.(); launched.push(`${machine}/t${launched.length + 1}`); return { address: launched.at(-1)! } }
    if (method === 'terminal.get') {
      if (launched.includes(p.terminal as string)) return { state: 'running' }
      throw new CoreError('not_found', 'no such terminal')
    }
    throw new Error(`unexpected ${method}`)
  }
  const deps = {
    call, store, machines: () => [{ key: machine, label: machine, local: false, status: 'online' }], quotas: async () => ({}),
    panes: () => [], workspaces: () => [], settle: async () => {}, recent: async () => [], remember: async () => {}, launchWatchMs: 0, graceMs: 0, confirmMs: 0,
  } as unknown as PmLaunchDeps
  const old = { id: 'old', task: 'WEB-2', role: 'worker', program: 'claude', model: 'opus', machine, worktree: '/w', branch: 'task/WEB-2', instructions: '/i.md', attempt: 1, state: 'running', terminal: `${machine}/t99`, startedAt: Date.now() - 3_600_000 } as Run
  await store.saveRun(old)
  await store.saveTask({ ...(await store.task('WEB-2'))!, state: 'working', run: 'old', step: { at: 1, id: 'work', since: old.startedAt } as never })
  return { store, deps, hooks }
}
const later = (ms: number) => { const real = Date.now.bind(Date); vi.spyOn(Date, 'now').mockImplementation(() => real() + ms) }

// Starts WEB-1 up to a point of its launch, and holds it there until go().
async function heldStart(s: Awaited<ReturnType<typeof setup>>, point: 'prepare' | 'run') {
  let go!: () => void, reached!: () => void
  const gate = new Promise<void>((r) => { go = r }), at = new Promise<void>((r) => { reached = r })
  s.hooks[point] = async () => { reached(); await gate }
  const start = startTask(s.deps, 'WEB-1')
  await Promise.race([at, start.then(() => { throw new Error(`never reached ${point}`) })])
  return { go, start }
}
async function check(s: Awaited<ReturnType<typeof setup>>) {
  const incidents = await s.store.incidents()
  expect(incidents.map(i => i.tasks)).toEqual([['WEB-2']]) // the missing worker, and only it
  expect(await s.store.task('WEB-2')).toMatchObject({ state: 'waiting' })
  expect((await s.store.runs()).find(r => r.id === 'old')).toMatchObject({ state: 'ended', endedBy: 'lost' })
  expect(await s.store.task('WEB-1')).toMatchObject({ state: 'working' })
  expect((await s.store.runs()).filter(r => r.task === 'WEB-1')).toMatchObject([{ state: 'running', terminal: expect.any(String) }])
}

describe('reconcileRuns while an agent is being started', () => {
  it('leaves alone a run saved while the terminals are listed, after a slow preparation', async () => {
    const s = await setup(true)
    const preparing = await heldStart(s, 'prepare')
    later(31_000)
    let go!: () => void
    s.hooks.list = async () => {
      expect((await s.store.runs()).map(r => r.task)).toEqual(['WEB-2'])
      const gate = new Promise<void>((r) => { go = r })
      const launching = new Promise<void>((r) => { s.hooks.run = async () => { r(); await gate } })
      preparing.go()
      await launching
    }
    await reconcileRuns(s.deps)
    go(); await preparing.start
    await check(s)
  })

  it('leaves alone a run already waiting for its terminal', async () => {
    const s = await setup()
    const held = await heldStart(s, 'run')
    later(31_000)
    await reconcileRuns(s.deps)
    held.go(); await held.start
    await check(s)
  })

  it('does not bring back a run that ended while the terminals were listed', async () => {
    const s = await setup()
    s.hooks.list = async () => { await s.store.saveRun({ ...(await s.store.runs()).find(r => r.id === 'old')!, state: 'ended', endedBy: 'user' } as Run) }
    await reconcileRuns(s.deps)
    expect(await s.store.incidents()).toEqual([])
    expect((await s.store.runs()).find(r => r.id === 'old')).toMatchObject({ state: 'ended', endedBy: 'user' })
  })

  it.each(['gone', 'there'])('a run stopped during the checks stays ended, its agent found %s', async (found) => {
    const s = await setup()
    const old = (await s.store.runs())[0]!
    const task = (await s.store.task('WEB-2'))!
    await s.store.saveTask({ ...task, step: { ...task.step!, started: true } as never })
    // Another run whose terminal is gone: asking about it is when the stop lands.
    await s.store.saveRun({ ...old, id: 'other', task: 'WEB-1', terminal: `${old.machine}/t98` })
    if (found === 'there') s.hooks.listed = [{ address: old.terminal, state: 'running', labels: { [LABEL.install]: await s.store.install(), [LABEL.run]: 'old' } }]
    s.hooks.ask = async () => { await stopTask(s.deps, 'WEB-2', { who: 'user' } as never, 'enough', 'user') }
    await reconcileRuns(s.deps)
    expect((await s.store.runs()).find(r => r.id === 'old')).toMatchObject({ state: 'ended', endedBy: 'stopped' })
    expect(await s.store.task('WEB-2')).toMatchObject({ state: 'waiting', stopped: { why: 'enough' }, waiting: expect.stringContaining('enough') })
    expect((await s.store.incidents()).flatMap(i => i.runs)).toEqual(['other'])
  })
})

describe('the watchdog while an agent is being started', () => {
  const run = async (s: Awaited<ReturnType<typeof setup>>, id: string) => (await s.store.runs()).find(r => r.id === id)
  const late = () => Date.now() + STARTING_MS + 1000

  it('leaves a start longer than a minute to its launch, and ends one left by an earlier process', async () => {
    const s = await setup()
    const held = await heldStart(s, 'run')
    await s.store.saveRun({ ...(await run(s, 'old'))!, state: 'starting', terminal: undefined })
    await watchAgents(s.deps, async () => [], late())
    expect(await run(s, 'old')).toMatchObject({ state: 'ended', endedBy: 'lost' })
    expect((await s.store.runs()).filter(r => r.task === 'WEB-1')).toMatchObject([{ state: 'starting' }])
    held.go(); await held.start
    expect((await s.store.runs()).filter(r => r.task === 'WEB-1')).toMatchObject([{ state: 'running', terminal: expect.any(String) }])
  })

  it('leaves a run settled, or its task started again, while its machine was asked', async () => {
    const s = await setup()
    const left = { ...(await run(s, 'old'))!, state: 'starting' as const, terminal: undefined }
    await s.store.saveRun(left)
    s.hooks.ask = async () => { await s.store.saveRun({ ...left, state: 'running', terminal: 'x/t1' }) }
    await watchAgents(s.deps, async () => [], late())
    expect(await run(s, 'old')).toMatchObject({ state: 'running', terminal: 'x/t1' })
    await s.store.saveRun(left)
    let release: (() => void) | undefined
    s.hooks.ask = async () => { release = holdStart('WEB-2', 'worker', 'a start') }
    await watchAgents(s.deps, async () => [], late())
    expect(await run(s, 'old')).toMatchObject({ state: 'starting' })
    release!()
  })
})
