// retryWith on a verdict step: the worker goes on with another model once that
// review keeps sending the work back; not set, the same worker gets every round.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPmStore } from '../server/utils/pmStore'
import { startTask, type PmLaunchDeps } from '../server/utils/pmLaunch'
import { advanceTick } from '../server/utils/pmAdvance'
import { reviveWorker } from '../server/utils/pmRelease'
import { onEvent } from '../shared/pm/steps'
import { reviewerPlan, taskPlan, type Run, type Task } from '../shared/pm/run'
import { retryPlan, sameTalk } from '../shared/pm/retryWith'
import { describeStep } from '../shared/pm/describe'
import { changeSummary, workflowChanges } from '../shared/pm/workflowChanges'
import { validateTemplate, type Prefs, type RetryWith, type Step, type Template } from '../shared/pm/workflow'

const STRONG = 'claude-strong-1', retryWith: RetryWith = { model: STRONG, fresh: 5 }
const review = (id: string, more: Partial<Step> = {}): Step => ({ id, holder: 'reviewer', ends: 'verdict', sendBack: 'work', rounds: 6, ...more })
const flow = (more: Partial<Step> = { retryWith }, prefs: Prefs = {}): Template => ({
  id: 'demo', prefs: { agent: 'claude', model: 'claude-base-1', reviewModel: 'claude-review-1', ...prefs },
  taskTypes: { task: { steps: [{ id: 'todo' }, { id: 'work', holder: 'worker', ends: 'report' }, review('review', more), review('security'), { id: 'done' }] } },
})

describe('retryWith in a workflow', () => {
  const errors = (more: Partial<Step>, prefs?: Prefs) => validateTemplate(flow(more, prefs), []).map(e => [e.path.replace('taskTypes.task.steps[2].', ''), e.message])
  it('is checked at save: its model, its send-backs within the rounds, a verdict step only', () => {
    expect(errors({ retryWith })).toEqual([])
    expect(errors({ retryWith: { model: STRONG } })).toEqual([])
    expect(errors({ rounds: undefined, retryWith: { model: STRONG } })).toEqual([['retryWith.from', 'starts at send-back 3, but the step sends back 2 times at most: raise rounds']])
    expect(errors({ retryWith: { model: STRONG, from: 4, fresh: 3 } })).toEqual([['retryWith.fresh', 'must be a whole number, 4 or more']])
    expect(errors({ retryWith: { model: STRONG, fresh: 7 } })).toEqual([['retryWith.fresh', 'starts at send-back 7, but the step sends back 6 times at most: raise rounds']])
    expect(errors({ retryWith: { model: 'claude-base-1' } })).toEqual([['retryWith.model', 'retryWith must use another model than the worker (claude-base-1) (task type task)']])
    expect(errors({ retryWith: { model: 'claude-review-1' } })).toEqual([['retryWith.model', 'retryWith must use another model than the reviewer (claude-review-1) (task type task)']])
    expect(errors({ retryWith: { model: 'gpt-x' } })[0]![1]).toContain('model gpt-x is a Codex model; claude needs a Claude model')
    expect(errors({ ends: 'report', sendBack: undefined, rounds: undefined, retryWith })).toEqual([['retryWith', 'only for a step that ends with verdict']])
  })

  it('reads in the step\'s sentence and in a proposal', () => {
    expect(describeStep(review('review', { retryWith }))).toContain('After repeated send-backs, the worker goes on with claude-strong-1 from send-back 3, in a new conversation from send-back 5.')
    expect(changeSummary(workflowChanges(flow({}), flow()))).toEqual(['task: review retryWith: none → claude-strong-1 from send-back 3, in a new conversation from send-back 5'])
  })

  it('never changes the reviewer, nor the worker of a task it does not fit or the user picked', () => {
    const step = { at: 1, started: true, since: 5, backFrom: 'review', proofs: {}, rounds: { review: 3 } }
    const task = (more: Partial<Task> = {}) => ({ id: 'D-1', type: 'task', step, ...more }) as Task
    expect(retryPlan(flow(), task())).toMatchObject({ model: STRONG, retry: { step: 'review' } })
    expect(reviewerPlan(flow({ retryWith }, { reviewModel: 'same' }), task())).toMatchObject({ model: 'claude-base-1' })
    expect(retryPlan(flow(), task({ picked: 5 }))).toMatchObject({ model: 'claude-base-1' })
    expect(retryPlan(flow(), task({ prefs: { agent: 'codex', model: 'gpt-x' } }))).toEqual({ program: 'codex', model: 'gpt-x' })
    expect(retryPlan(flow(), task({ prefs: { reviewModel: STRONG } }))).toMatchObject({ model: 'claude-base-1' })
  })

  it('goes on in the same conversation to its model and back to the task\'s own, never to one the user set since', () => {
    const own = { program: 'omp', model: 'demo/base' }, strong = { program: 'omp', model: 'demo/strong', retry: { step: 'review', own: 'demo/base' } }
    expect([sameTalk(strong, own), sameTalk(own, strong), sameTalk({ program: 'omp', model: 'demo/picked' }, strong)]).toEqual([true, true, false])
  })
})

describe('retryWith on the server', () => {
  let dir = '', n = 0
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-retry-')) })
  afterEach(() => fs.rm(dir, { recursive: true, force: true }))

  async function setup(t: Template, opts: { kill?: () => Promise<unknown>, run?: (n: number) => void } = {}) {
    const store = createPmStore(path.join(dir, String(++n)))
    await store.setEnabled(true)
    await store.saveTemplate(t)
    await store.addProject({ key: 'DM', machine: 'm1', path: '/home/u/dm', template: 'demo' }, async (_m, p) => p)
    await store.addTask({ project: 'DM', title: 'Fix it', type: 'task' })
    const sent: string[] = [], lines: string[] = [], files: Record<string, string> = {}, limited = new Set<string>()
    const install = await store.install()
    const call = async (method: string, p: Record<string, unknown>) => {
      if (method === 'machine.exec') {
        const [, , script, , ...args] = p.argv as string[]
        const out = script!.includes('command -v') ? 'claude\ncodex\nomp' : script!.includes('$HOME') && !script!.includes('.omp') ? '/home/u' : ''
        if (p.input) files[args[0]!] = Buffer.from(p.input as string, 'base64').toString()
        return { code: 0, stdout: Buffer.from(out).toString('base64') }
      }
      if (method === 'terminal.run') {
        lines.push(String(p.line))
        opts.run?.(lines.length)
        return { address: `m1/t${lines.length}` }
      }
      if (method === 'terminal.list') return { terminals: (await store.runs()).filter(r => r.state !== 'ended').map(r => ({ address: r.terminal, labels: { 'wherdr.install': install, 'wherdr.task': r.task, 'wherdr.run': r.id, 'wherdr.role': r.role }, state: 'running' })) }
      if (method === 'terminal.send') sent.push(`${p.terminal}: ${p.text}`)
      if (method === 'terminal.kill' && opts.kill) return opts.kill()
      if (['terminal.get', 'terminal.kill', 'terminal.label', 'terminal.send', 'terminal.read'].includes(method)) return { state: 'running' }
      throw new Error(`unexpected ${method}`)
    }
    const panes = () => [...limited].map(coreAddress => ({ coreAddress, usageLimit: { program: 'claude', resetsAt: null, automatic: false, source: 'screen' } }))
    const deps = { call, store, panes, quotas: async () => ({ claude: null, codex: null, accounts: [] }), machines: () => [{ key: 'm1', label: 'm1', local: false, status: 'online' }], launchWatchMs: 0 } as unknown as PmLaunchDeps
    const task = async () => (await store.task('DM-1'))!
    let now = Date.now()
    const event = async (ev: Parameters<typeof onEvent>[2]) => {
      const x = await task()
      const r = onEvent(taskPlan((await store.workflow('DM'))!, x), x.step!, ev, ++now)
      if (r.refused) throw new Error(r.refused)
      await store.saveTask({ ...x, step: r.state })
    }
    // The worker reports, reviews before `by` pass, `by` sends it back; then the engine's pass.
    const sendBack = async (by = 'review', tick = true) => {
      await event({ kind: 'report', from: 'worker' })
      if (by === 'security') await event({ kind: 'verdict', from: 'reviewer', findings: [] })
      await event({ kind: 'verdict', from: 'reviewer', findings: [{ id: 'no-test', severity: 'major', title: 'No test', proof: '0 tests' }] })
      if (tick) await advanceTick(deps)
    }
    const workers = async () => (await store.runs()).filter(r => r.role === 'worker').sort((a, b) => a.startedAt - b.startedAt)
    const live = async () => { const l = (await workers()).filter(r => r.state !== 'ended'); expect(l).toHaveLength(1); return l[0]! }
    await startTask(deps, 'DM-1')
    return { store, deps, task, event, sendBack, workers, live, sent, lines, files, limited, log: async () => (await task()).log!.map(e => e.text) }
  }

  it('not set: the same worker on the same model gets every round', async () => {
    const s = await setup(flow({}))
    for (let i = 0; i < 6; i++) await s.sendBack()
    expect(s.lines).toHaveLength(1)
    expect(s.sent).toHaveLength(6)
  })

  it('two rounds as today, then the model in the same conversation, a new one from the fifth, then the user decides', async () => {
    const s = await setup(flow())
    const first = await s.live()
    await s.sendBack()
    await s.sendBack()
    expect([s.lines.length, s.sent.length]).toEqual([1, 2])
    await s.sendBack()
    const third = await s.live()
    expect(third).toMatchObject({ model: STRONG, session: first.session, worktree: first.worktree, retry: { step: 'review' } })
    expect(s.lines[1]).toContain(`'--resume' '${first.session}'`)
    expect(s.lines[1]).toContain('no-test [major] No test')
    expect(await s.log()).toContainEqual(expect.stringContaining('work: claude-strong-1 takes over from claude-base-1, review sent it back 3 times'))
    await s.sendBack()
    expect([s.lines.length, s.sent.length]).toEqual([2, 3])
    await s.sendBack()
    const fifth = await s.live()
    expect(fifth).toMatchObject({ model: STRONG, worktree: first.worktree, retry: { step: 'review', fresh: true } })
    expect(fifth.session).not.toBe(first.session)
    expect(s.files[fifth.instructions]).toMatch(/## Handover[\s\S]*no-test \[major\] No test/)
    await s.sendBack()
    expect([s.lines.length, s.sent.length]).toEqual([3, 4])
    await s.sendBack()
    expect((await s.task()).step!.yourTurn).toMatchObject({ reason: 'rounds' })
    expect(s.lines).toHaveLength(3)
  })

  it('another review\'s send-back, or the setting removed, gives the work back to the task\'s own model', async () => {
    const s = await setup(flow())
    for (let i = 0; i < 3; i++) await s.sendBack()
    await s.sendBack('security')
    expect(await s.live()).toMatchObject({ model: 'claude-base-1' })
    expect((await s.live()).retry).toBeUndefined()
    await s.sendBack()
    expect(await s.live()).toMatchObject({ model: STRONG })
    await s.store.saveWorkflow('DM', flow({}))
    await s.sendBack()
    expect(await s.live()).toMatchObject({ model: 'claude-base-1' })
  })

  it('a worker released or gone is started on the model its send-backs call for, in its conversation', async () => {
    const s = await setup(flow())
    for (let i = 0; i < 2; i++) await s.sendBack()
    await s.sendBack('review', false)
    const was = await s.live()
    await s.store.saveRun({ ...was, state: 'ended', endedBy: 'released' })
    await advanceTick(s.deps)
    expect(await s.live()).toMatchObject({ model: STRONG, session: was.session })
    // Later steps keep it: nothing sent the work back since.
    await s.event({ kind: 'report', from: 'worker' })
    await s.store.saveRun({ ...(await s.live()), state: 'ended', endedBy: 'released' })
    await reviveWorker(s.deps, 'DM-1', 'a conflict', 'Merge main', undefined, undefined, 'Merge main')
    expect(await s.live()).toMatchObject({ model: STRONG, session: was.session })
  })

  it('a worker whose terminal cannot be ended keeps the task, said once, then is replaced', async () => {
    let stuck = true
    const s = await setup(flow(), { kill: async () => { if (stuck) throw new Error('no answer from m1') } })
    for (let i = 0; i < 3; i++) await s.sendBack()
    await advanceTick(s.deps)
    expect(s.lines).toHaveLength(1)
    expect((await s.log()).filter(l => l.includes('could not be ended (no answer from m1)'))).toHaveLength(1)
    stuck = false
    await advanceTick(s.deps)
    expect(await s.live()).toMatchObject({ model: STRONG })
  })

  it('a start that fails waits with its reason, and the next start is on the same model', async () => {
    const s = await setup(flow(), { run: (i) => { if (i === 2) throw new Error('m1 is busy') } })
    for (let i = 0; i < 3; i++) await s.sendBack()
    expect(await s.task()).toMatchObject({ state: 'waiting', waiting: 'herdr-core refused to start claude: m1 is busy' })
    await startTask(s.deps, 'DM-1', { by: 'user' })
    expect(await s.live()).toMatchObject({ model: STRONG })
  })

  it('a stop saved while the worker ends wins: no other starts', async () => {
    let stop = async () => {}
    const s = await setup(flow(), { kill: () => stop() })
    stop = async () => { await s.store.updateTask('DM-1', x => ({ ...x, stopped: { by: 'user', why: 'stop', at: 1 } })) }
    for (let i = 0; i < 3; i++) await s.sendBack()
    expect(s.lines).toHaveLength(1)
  })

  it('an omp worker\'s session is taken up on the new model too', async () => {
    const s = await setup(flow({ retryWith: { model: 'demo/strong' } }, { agent: 'omp', model: 'demo/base', reviewModel: 'demo/review' }))
    await s.store.saveRun({ ...(await s.live()), session: '/home/u/.omp/agent/sessions/dm/a.jsonl' } as Run)
    for (let i = 0; i < 3; i++) await s.sendBack()
    expect(s.lines).toHaveLength(2)
    expect(s.lines[1]).toMatch(/'--model' 'demo\/strong' '--resume=\/home\/u\/\.omp\/agent\/sessions\/dm\/a\.jsonl'/)
  })

  it('on its usage limit, the fallback still takes the step over, and keeps the next round', async () => {
    const s = await setup(flow({ retryWith }, { fallbackAgent: 'codex', fallbackModel: 'gpt-x' }))
    for (let i = 0; i < 3; i++) await s.sendBack()
    s.limited.add('m1/t2')
    await advanceTick(s.deps)
    expect(await s.live()).toMatchObject({ program: 'codex', model: 'gpt-x' })
    await s.sendBack()
    expect(s.lines).toHaveLength(3)
    expect(s.sent.at(-1)).toMatch(/^m1\/t3: /)
  })
})
