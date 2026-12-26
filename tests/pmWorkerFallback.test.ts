// The worker's fallback (prefs fallbackAgent, fallbackModel): started instead
// when the worker's account is out at a start, or when a running worker hits
// its usage limit (once per step); none set, nothing changes.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPmStore } from '../server/utils/pmStore'
import { startTask, type PmLaunchDeps } from '../server/utils/pmLaunch'
import { advanceTick } from '../server/utils/pmAdvance'
import { wherdr } from '../shared/pm/examples'
import { modelRefusal, workerFallback, type Task } from '../shared/pm/run'
import { validateTemplate, type Prefs } from '../shared/pm/workflow'

const FALLBACK = { fallbackAgent: 'codex', fallbackModel: 'gpt-6.1-sol' }

describe('the worker fallback pair', () => {
  const task = (prefs: Task['prefs'] = {}) => ({ type: 'simple', prefs })
  it('both or none, under the reviewer\'s rules, checked at save and at task add', () => {
    const errors = (prefs: Prefs) => validateTemplate({ ...wherdr, prefs: { ...wherdr.prefs, ...prefs } }, []).map(e => [e.path, e.message])
    expect(errors(FALLBACK)).toEqual([])
    expect(errors({ fallbackAgent: 'codex' })).toEqual([['prefs.fallbackAgent', 'fallbackAgent and fallbackModel go together']])
    expect(errors({ fallbackAgent: 'codex', fallbackModel: 'sonnet' })).toContainEqual(['prefs.fallbackModel', 'model sonnet is a Claude model; codex needs a Codex model: set prefs.fallbackModel (task type simple)'])
    expect(errors({ fallbackAgent: 'claude', fallbackModel: 'claude-opus-5-5' })).toContainEqual(['prefs.fallbackModel', 'The fallback worker must use another model than the worker (claude-opus-5-5), or set fallbackModel to "same" (task type simple)'])
    expect(workerFallback(wherdr, task(FALLBACK))).toEqual({ program: 'codex', model: 'gpt-6.1-sol' })
    expect(workerFallback(wherdr, task())).toBeUndefined()
    expect(modelRefusal(wherdr, task({ fallbackModel: 'gpt-6.1-sol' }))).toBe('fallbackAgent and fallbackModel go together')
  })
})

describe('the worker fallback on the server', () => {
  let dir = ''
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-fallback-')) })
  afterEach(() => fs.rm(dir, { recursive: true, force: true }))

  // A task on m1 whose Claude account is `out` (the engine's reading), its panes' usage limits in `limited`.
  async function setup(prefs: Prefs, out = false) {
    const store = createPmStore(dir)
    await store.setEnabled(true)
    await store.saveTemplate({ ...wherdr, prefs: { ...wherdr.prefs, ...prefs } })
    await store.addProject({ key: 'WH', machine: 'm1', path: '/home/u/wh', template: 'wherdr' }, async (_m, p) => p)
    await store.addTask({ project: 'WH', title: 'Fix it', type: 'simple' })
    const calls: [string, Record<string, unknown>][] = [], files: Record<string, string> = {}, limited = new Set<string>()
    const call = async (method: string, p: Record<string, unknown>) => {
      calls.push([method, p])
      if (method === 'machine.exec') {
        const [, , script, , ...args] = p.argv as string[]
        if (script!.includes('command -v')) return { code: 0, stdout: Buffer.from('claude\ncodex').toString('base64') }
        if (script!.includes('$HOME')) return { code: 0, stdout: Buffer.from('/home/u').toString('base64') }
        if (p.input) files[args[0]!] = Buffer.from(p.input as string, 'base64').toString()
        return { code: 0, stdout: '' }
      }
      if (method === 'terminal.run') return { address: `m1/t${calls.filter(c => c[0] === 'terminal.run').length}` }
      if (method === 'terminal.list') return { terminals: (await store.runs()).filter(r => r.state !== 'ended').map(r => ({ address: r.terminal, labels: { 'wherdr.install': install, 'wherdr.task': r.task, 'wherdr.run': r.id, 'wherdr.role': r.role }, state: 'running' })) }
      if (['terminal.get', 'terminal.kill', 'terminal.label', 'terminal.send', 'terminal.read'].includes(method)) return { state: 'running' }
      throw new Error(`unexpected ${method}`)
    }
    const install = await store.install(), now = Date.now()
    const quotas = async () => ({ claude: out ? { at: now, five: null, week: null, limited: { resetsAt: now + 3_600_000 } } : null, codex: null, accounts: [] })
    const panes = () => [...limited].map(coreAddress => ({ coreAddress, usageLimit: { program: 'claude', resetsAt: null, automatic: false, source: 'screen' } }))
    const deps = { call, store, quotas, panes, machines: () => [{ key: 'm1', label: 'm1', local: false, status: 'online' }], launchWatchMs: 0 } as unknown as PmLaunchDeps
    const started = () => calls.filter(c => c[0] === 'terminal.run').map(c => String(c[1].line).match(/exec (\w+) /)?.[1])
    const log = async () => (await store.task('WH-1'))!.log!.map(e => e.text)
    return { store, deps, limited, started, log, files }
  }

  it('the worker\'s account out at the start: the fallback starts instead, the log says why', async () => {
    const { deps, started, log } = await setup(FALLBACK, true)
    expect(await startTask(deps, 'WH-1')).toMatchObject({ state: 'working' })
    expect(started()).toEqual(['codex'])
    expect(await log()).toContainEqual(expect.stringMatching(/^Claude out of quota until \d\d:\d\d: the fallback worker starts instead \(codex gpt-6\.1-sol\)$/))
  })

  it('a worker on its usage limit mid-step: ended, the fallback takes the step over once, in the same worktree', async () => {
    const { store, deps, limited, started, log, files } = await setup(FALLBACK)
    await startTask(deps, 'WH-1')
    limited.add('m1/t1')
    await advanceTick(deps)
    expect(started()).toEqual(['claude', 'codex'])
    expect((await store.runs()).find(r => r.terminal === 'm1/t1')).toMatchObject({ state: 'ended', endedBy: 'stopped' })
    expect(await log()).toContain('work: Claude hit its usage limit (claude claude-opus-5-5): the fallback worker takes the step over in the same worktree')
    expect(files['/home/u/.wherdr/pm/tasks/WH-1/instructions.md']).toMatch(/## Handover[\s\S]*An earlier agent \(claude, claude-opus-5-5\)[\s\S]*Claude hit its usage limit/)
    // The fallback on a limit too, at the same step: no second switch.
    limited.add('m1/t2')
    await advanceTick(deps)
    expect(started()).toEqual(['claude', 'codex'])
  })

  it('no fallback set: a worker on its usage limit is left as today', async () => {
    const { deps, limited, started } = await setup({})
    await startTask(deps, 'WH-1')
    limited.add('m1/t1')
    await advanceTick(deps)
    expect(started()).toEqual(['claude'])
  })
})
