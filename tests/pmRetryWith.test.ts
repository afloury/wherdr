// retryWith on a verdict step: the worker goes on with another model once that
// review keeps sending the work back; not set, the same worker gets every round.
import fs from 'node:fs/promises'
import os from 'node:os'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CoreError } from '../server/utils/core'
import { forgetMemory } from '../server/utils/pmMemory'
import { createPmStore } from '../server/utils/pmStore'
import { startTask, type PmLaunchDeps } from '../server/utils/pmLaunch'
import { advanceTick } from '../server/utils/pmAdvance'
import { reviveWorker } from '../server/utils/pmRelease'
import { resumeTask, stopTask } from '../server/utils/pmStop'
import { watchAgents } from '../server/utils/pmWatchdog'
import { onEvent } from '../shared/pm/steps'
import { CODEX_OPEN_SCRIPT, codexWorker } from '../shared/pm/release'
import { PROCS_SCRIPT } from '../shared/pm/procs'
import { reviewerPlan, taskPlan, type Run, type Task } from '../shared/pm/run'
import { retryPlan, sameTalk } from '../shared/pm/retryWith'
import { describeStep } from '../shared/pm/describe'
import { changeSummary, workflowChanges } from '../shared/pm/workflowChanges'
import { validateTemplate, type Prefs, type RetryWith, type Step, type Template } from '../shared/pm/workflow'

const quotas = vi.hoisted(() => ({ q: null as unknown }))
vi.mock('../server/utils/quotas', async orig => ({ ...(await orig<object>()), readQuotas: async () => quotas.q ?? { claude: null, codex: null } }))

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
    expect(errors({ retryWith }, { reviewFallbackAgent: 'claude', reviewFallbackModel: STRONG })).toEqual([['retryWith.model', `retryWith must use another model than the fallback reviewer (${STRONG}) (task type task)`]])
    expect(errors({ retryWith: { model: 'gpt-x' } })[0]![1]).toContain('model gpt-x is a Codex model; claude needs a Claude model')
    expect(errors({ ends: 'report', sendBack: undefined, rounds: undefined, retryWith })).toEqual([['retryWith', 'only for a step that ends with verdict']])
  })

  it('reads in the step\'s sentence and in a proposal', () => {
    expect(describeStep(review('review', { retryWith }))).toContain('After repeated send-backs, the worker goes on with claude-strong-1 from send-back 3, in a new conversation each time from send-back 5.')
    expect(changeSummary(workflowChanges(flow({}), flow()))).toEqual(['task: review retryWith: none → claude-strong-1 from send-back 3, in a new conversation each time from send-back 5'])
  })

  it('never changes the reviewer, nor the worker of a task it does not fit or the user picked', () => {
    const step = { at: 1, started: true, since: 5, backFrom: 'review', proofs: {}, rounds: { review: 3 } }
    const task = (more: Partial<Task> = {}) => ({ id: 'D-1', type: 'task', step, ...more }) as Task
    expect(retryPlan(flow(), task())).toMatchObject({ model: STRONG, retry: { step: 'review' } })
    expect(reviewerPlan(flow({ retryWith }, { reviewModel: 'same' }), task())).toMatchObject({ model: 'claude-base-1' })
    expect(retryPlan(flow(), task({ picked: 5 }))).toMatchObject({ model: 'claude-base-1' })
    expect(retryPlan(flow(), task({ prefs: { agent: 'codex', model: 'gpt-x' } }))).toEqual({ program: 'codex', model: 'gpt-x' })
    for (const k of ['reviewModel', 'reviewFallbackModel']) expect(retryPlan(flow(), task({ prefs: { [k]: STRONG } }))).toMatchObject({ model: 'claude-base-1' })
  })

  it('goes on in the same conversation to its model and back to the task\'s own, never to one the user picked', () => {
    const own = { program: 'omp', model: 'demo/base' }, strong = { program: 'omp', model: 'demo/strong', retry: { step: 'review', own: 'demo/base' } }
    expect([sameTalk(strong, own), sameTalk(own, strong), sameTalk({ program: 'omp', model: 'demo/picked' }, strong)]).toEqual([true, true, false])
    expect(sameTalk(own, strong, true)).toBe(false)
  })
})

describe('retryWith on the server', () => {
  let dir = '', n = 0
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-retry-')) })
  afterEach(() => { quotas.q = null; return fs.rm(dir, { recursive: true, force: true }) })

  async function setup(t: Template, opts: { kill?: () => Promise<unknown>, run?: (n: number) => unknown, list?: () => unknown, send?: () => void, exit?: (n: number) => boolean, out?: (s: string, args: string[]) => string | undefined } = {}) {
    const store = createPmStore(path.join(dir, String(++n)))
    await store.setEnabled(true)
    await store.saveTemplate(t)
    await store.addProject({ key: 'DM', machine: 'm1', path: '/home/u/dm', template: 'demo' }, async (_m, p) => p)
    await store.addTask({ project: 'DM', title: 'Fix it', type: 'task' })
    const sent: string[] = [], lines: string[] = [], killed: string[] = [], status: Record<string, string> = {}, done = new Set<string>(), extra: Record<string, unknown>[] = [], files: Record<string, string> = {}, limited = new Set<string>()
    const install = await store.install()
    const call = async (method: string, p: Record<string, unknown>) => {
      if (method === 'machine.exec') {
        const [, , script, , ...args] = p.argv as string[]
        const out = script!.includes('command -v') ? 'claude\ncodex\nomp' : script!.includes('$HOME') && !script!.includes('.omp') ? '/home/u' : ''
        if (p.input) files[args[0]!] = Buffer.from(p.input as string, 'base64').toString()
        return { code: 0, stdout: Buffer.from(opts.out?.(script!, args) ?? out).toString('base64') }
      }
      if (method === 'terminal.run') {
        lines.push(String(p.line))
        await opts.run?.(lines.length)
        return { address: `m1/t${lines.length}` }
      }
      if (method === 'terminal.list') return { terminals: [...extra, ...(await store.runs()).filter(r => r.state !== 'ended' && r.terminal && !extra.some(x => x.address === r.terminal)).map(r => ({ address: r.terminal, labels: { 'wherdr.install': install, 'wherdr.task': r.task, 'wherdr.run': r.id, 'wherdr.role': r.role, ...(done.has(r.terminal!) ? { 'wherdr.report': 'done' } : {}) }, state: 'running', status: status[r.terminal!] }))] }
      if (method === 'machine.list' && opts.list) return opts.list()
      if (method === 'terminal.send') {
        sent.push(`${p.terminal}: ${p.text}`)
        opts.send?.()
      }
      if (method === 'terminal.kill') {
        await opts.kill?.()
        killed.push(String(p.terminal))
        extra.splice(0, extra.length, ...extra.filter(x => x.address !== p.terminal))
      }
      if (method === 'terminal.get' && opts.out) return { state: 'running', pid: 41 }
      if (method === 'terminal.get' && opts.exit?.(lines.length)) return { state: 'finished', exit_code: 1 }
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
    return { store, deps, task, event, sendBack, workers, live, sent, lines, files, limited, killed, status, done, extra, log: async () => (await task()).log!.map(e => e.text) }
  }

  it('not set: the same worker on the same model gets every round', async () => {
    const s = await setup(flow({}))
    for (let i = 0; i < 6; i++) await s.sendBack()
    expect(s.lines).toHaveLength(1)
    expect(s.sent).toHaveLength(6)
  })

  it('two rounds as today, then the model in the same conversation, a new one for each from the fifth, then the user decides', async () => {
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
    expect(fifth).toMatchObject({ model: STRONG, worktree: first.worktree, retry: { step: 'review', fresh: 5 } })
    expect(fifth.session).not.toBe(first.session)
    expect(s.files[fifth.instructions]).toMatch(/## Handover[\s\S]*no-test \[major\] No test/)
    await advanceTick(s.deps)
    expect(await s.live()).toMatchObject({ id: fifth.id })
    await s.sendBack()
    const sixth = await s.live()
    expect(sixth).toMatchObject({ model: STRONG, retry: { step: 'review', fresh: 6 } })
    expect(new Set([first.session, fifth.session, sixth.session]).size).toBe(3)
    expect([s.lines.length, s.sent.length]).toEqual([4, 3])
    await s.sendBack()
    expect((await s.task()).step!.yourTurn).toMatchObject({ reason: 'rounds' })
    expect(s.lines).toHaveLength(4)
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
    expect((await s.task()).held).toContain('could not be ended')
    stuck = false
    await advanceTick(s.deps)
    expect(await s.live()).toMatchObject({ model: STRONG })
  })

  it('a start that fails waits with its reason, and the next start is on the same model', async () => {
    const s = await setup(flow(), { run: (i) => { if (i === 2) throw new Error('m1 is busy') } })
    for (let i = 0; i < 3; i++) await s.sendBack()
    expect(await s.task()).toMatchObject({ state: 'waiting', waiting: 'herdr-core refused to start claude: m1 is busy' })
    const was = (await s.workers())[0]!
    await startTask(s.deps, 'DM-1', { by: 'user' })
    expect(await s.live()).toMatchObject({ model: STRONG, session: was.session })
    expect(s.lines[2]).toContain(`'--resume' '${was.session}'`)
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

  const thrice = async (s: Awaited<ReturnType<typeof setup>>) => { for (let i = 0; i < 3; i++) await s.sendBack() }
  const user = { who: 'user' } as const

  it('a stop saved while its machine is read or while it launches wins, and a skip then goes to the review', async () => {
    for (const at of ['list', 'run'] as const) {
      let act = async () => {}
      const s = await setup(flow(), { [at]: async () => { await act(); return at === 'list' ? { machines: [{ name: 'm1', state: 'connected' }] } : undefined } })
      act = async () => { act = async () => {}; await stopTask(s.deps, 'DM-1', user, 'wait', 'user') }
      await thrice(s)
      expect((await s.task()).stopped).toMatchObject({ why: 'wait' })
      expect((await s.workers()).filter(r => r.state !== 'ended')).toEqual([])
      expect(s.lines).toHaveLength(at === 'list' ? 1 : 2)
      if (at === 'run') expect(s.killed).toContain('m1/t2')
      await resumeTask(s.deps, 'DM-1', 'as-is', user, 'user')
      await advanceTick(s.deps)
      expect((await s.store.runs()).filter(r => r.role === 'reviewer' && r.state !== 'ended')).toHaveLength(1)
    }
  })

  it('a worker at work or blocked is never ended: the change waits on the card, past the watchdog', async () => {
    const s = await setup(flow())
    for (const st of ['working', 'blocked']) {
      s.status['m1/t1'] = st
      if (st === 'working') await thrice(s)
      else await advanceTick(s.deps)
      await watchAgents(s.deps, async () => [])
      expect([s.killed, s.lines.length]).toEqual([[], 1])
      expect((await s.task()).held).toContain('the worker is still at work, or waits for an answer')
    }
    s.status['m1/t1'] = 'idle'
    await advanceTick(s.deps)
    expect(await s.live()).toMatchObject({ model: STRONG })
    expect((await s.task()).held).toBeUndefined()
  })

  it('an account at its limit or a machine away holds the change with the worker kept, until it can start', async () => {
    let away = false
    const s = await setup(flow(), { list: () => ({ machines: away ? [] : [{ name: 'm1', state: 'connected' }] }) })
    const now = Date.now(), five = { used: 100, resetsAt: now + 3_600_000 }
    quotas.q = { claude: { at: now, five, week: { used: 50, resetsAt: now + 86_400_000 }, limited: { resetsAt: five.resetsAt } }, codex: null, accounts: [{ key: 'claude:a', program: 'claude', name: 'A', machines: ['m1'] }] }
    await thrice(s)
    expect((await s.task()).held).toContain('paced: the account hit its limit')
    quotas.q = null
    away = true
    await advanceTick(s.deps)
    expect(await s.task()).toMatchObject({ state: 'working', held: expect.stringContaining('Waits for m1 (offline)') })
    expect([s.killed, s.lines.length]).toEqual([[], 1])
    away = false
    await advanceTick(s.deps)
    expect(await s.live()).toMatchObject({ model: STRONG })
  })

  it('with no conversation to take up, the worker is kept and the task says why; Continue then starts a new one', async () => {
    const s = await setup(flow({ retryWith: { model: 'demo/strong' } }, { agent: 'omp', model: 'demo/base', reviewModel: 'demo/review' }))
    await thrice(s)
    expect(await s.task()).toMatchObject({ state: 'waiting', waiting: expect.stringContaining('no omp session of it is known') })
    expect([s.killed, s.lines.length]).toEqual([[], 1])
    await stopTask(s.deps, 'DM-1', user, 'go on', 'user')
    await resumeTask(s.deps, 'DM-1', 'continue', user, 'user')
    expect(await s.live()).toMatchObject({ model: 'demo/strong' })
    expect(s.lines[1]).not.toContain('--resume')
  })

  it('a resume the program refuses waits with its reason: no new conversation', async () => {
    const s = await setup(flow(), { exit: n => n === 2 })
    await thrice(s)
    expect(await s.task()).toMatchObject({ state: 'waiting', waiting: expect.stringContaining('claude stopped right after starting (exit code 1)') })
    expect(s.lines).toHaveLength(2)
  })

  it('the model the user picks after the change starts in a new conversation', async () => {
    const s = await setup(flow({ retryWith: { model: 'demo/strong' } }, { agent: 'omp', model: 'demo/base', reviewModel: 'demo/review' }))
    await s.store.saveRun({ ...(await s.live()), session: '/home/u/.omp/agent/sessions/dm/a.jsonl' } as Run)
    await thrice(s)
    await stopTask(s.deps, 'DM-1', user, 'switch', 'user')
    await s.store.updateTask('DM-1', x => ({ ...x, prefs: { model: 'demo/base' }, picked: x.step!.since }))
    await resumeTask(s.deps, 'DM-1', 'continue', user, 'user')
    expect(await s.live()).toMatchObject({ model: 'demo/base' })
    expect(s.lines.at(-1)).not.toContain('--resume')
  })

  it('a send-back whose answer is lost is never sent twice; the worker\'s report moves the task on', async () => {
    let lose = false
    const s = await setup(flow(), { send: () => { if (lose) throw new CoreError('timeout', 'no answer') } })
    await thrice(s)
    lose = true
    await s.sendBack()
    await advanceTick(s.deps)
    expect(s.sent).toHaveLength(3)
    expect(await s.task()).toMatchObject({ state: 'waiting', waiting: expect.stringContaining('may not have reached the worker (no answer)') })
    // A restart between the claim and the send reads the same.
    await s.store.updateTask('DM-1', x => ({ ...x, state: 'working', waiting: undefined }))
    await advanceTick(s.deps)
    expect(s.sent).toHaveLength(3)
    expect(await s.task()).toMatchObject({ state: 'waiting', waiting: expect.stringContaining('wherdr restarted') })
    s.done.add('m1/t2')
    await advanceTick(s.deps)
    const t = await s.task()
    expect(t).toMatchObject({ state: 'working', step: { at: 2 } })
    expect([t.waiting, t.handoff]).toEqual([undefined, undefined])
  })

  it('the worker reads its own step and the task as it is now', async () => {
    const t = flow()
    t.taskTypes.task!.steps = [{ id: 'todo' }, { id: 'draft', holder: 'worker', ends: 'report', instructions: 'Only draft a plan' }, { id: 'work', holder: 'worker', ends: 'report', instructions: 'Build the widget' }, ...t.taskTypes.task!.steps.slice(2)]
    const s = await setup(t)
    const file = (await s.live()).instructions
    expect(s.files[file]).toContain('Only draft a plan')
    await s.event({ kind: 'report', from: 'worker' })
    await s.sendBack()
    await s.sendBack()
    await s.store.updateTask('DM-1', x => ({ ...x, description: 'Blue, not red' }))
    await s.sendBack()
    expect(s.lines[1]).toContain(`Read ${file} again first`)
    expect(s.files[file]).toMatch(/Blue, not red[\s\S]*Build the widget/)
    expect(s.files[file]).not.toContain('Only draft a plan')
  })

  // herdr-core ran the third round's worker, its answer lost: it shows once `show` lists it.
  const lostStart = async (kill?: () => Promise<unknown>) => {
    const s = await setup(flow(), {
      kill,
      run: (i) => { if (i === 2) throw new CoreError('timeout', 'no answer') },
      list: () => ({ machines: [{ name: 'm1', id: 'core1', session: null, state: 'connected' }] }),
      // The machine's own list, without it.
      out: t => (t.includes('connect "$@"') ? '{"result":{"core":{"id":"core1"}}}\n{"result":{"terminals":[]}}' : undefined),
    })
    s.status['m1/t1'] = 'working'
    await thrice(s)
    s.status['m1/t1'] = 'idle'
    await advanceTick(s.deps)
    const late = (await s.workers()).at(-1)!, install = await s.store.install()
    return { ...s, late, show: (more = {}) => { s.extra.splice(0, 1, { address: 'm1/late', labels: { 'wherdr.install': install, 'wherdr.task': 'DM-1', 'wherdr.run': late.id, 'wherdr.role': 'worker' }, state: 'running', ...more }) } }
  }
  const reviewers = async (s: Awaited<ReturnType<typeof setup>>) => (await s.store.runs()).filter(r => r.role === 'reviewer' && r.state !== 'ended')

  it('a start herdr-core did not confirm keeps its hold and no told step until it shows', async () => {
    const s = await lostStart()
    await watchAgents(s.deps, async () => [])
    await advanceTick(s.deps)
    const t = await s.task()
    expect(t).toMatchObject({ state: 'working', held: expect.stringContaining('has not confirmed that claude-strong-1 started') })
    expect(t.step!.told).not.toBe(t.step!.since)
    expect((await s.log()).join()).not.toContain('started the worker again')
    s.show()
    await advanceTick(s.deps)
    expect(await s.live()).toMatchObject({ id: s.late.id, terminal: 'm1/late', model: STRONG })
    const now = await s.task()
    expect([now.held, now.step!.told]).toEqual([undefined, now.step!.since])
    expect([s.lines.length, s.sent.length]).toEqual([2, 2])
  })

  it('one that shows already ended waits with its reason; one that never shows is started again in the conversation', async () => {
    const s = await lostStart()
    s.show({ state: 'finished', exit_code: 1 })
    await advanceTick(s.deps)
    expect(await s.task()).toMatchObject({ state: 'waiting', waiting: 'claude stopped right after starting (exit code 1)' })
    const x = await lostStart()
    await watchAgents(x.deps, async () => [], Date.now() + 61_000)
    await advanceTick(x.deps)
    expect(await x.live()).toMatchObject({ model: STRONG, session: x.late.session })
    expect(x.lines).toHaveLength(3)
  })

  it('stopped and skipped while its start is not confirmed: no review beside it, before it is ended or known not to be there', async () => {
    for (const shows of [true, false]) {
      const s = await lostStart()
      await stopTask(s.deps, 'DM-1', user, 'wait', 'user')
      await expect(resumeTask(s.deps, 'DM-1', 'continue', user, 'user')).rejects.toThrow('not confirmed yet')
      await resumeTask(s.deps, 'DM-1', 'as-is', user, 'user')
      await advanceTick(s.deps)
      expect(await reviewers(s)).toEqual([])
      if (shows) s.show()
      else await watchAgents(s.deps, async () => [], Date.now() + 61_000)
      await advanceTick(s.deps)
      expect(s.killed.includes('m1/late')).toBe(shows)
      expect((await s.workers()).filter(r => r.state !== 'ended')).toEqual([])
      expect(await reviewers(s)).toHaveLength(1)
    }
  })

  it('a late one that could not be ended, holds the review and is ended on the next pass', async () => {
    let refuse = false
    const s = await lostStart(async () => { if (refuse) throw new Error('no answer') })
    await stopTask(s.deps, 'DM-1', user, 'wait', 'user')
    await resumeTask(s.deps, 'DM-1', 'as-is', user, 'user')
    refuse = true
    s.show()
    await advanceTick(s.deps)
    expect(await reviewers(s)).toEqual([])
    refuse = false
    await advanceTick(s.deps)
    expect([s.killed.at(-1), (await reviewers(s)).length]).toEqual(['m1/late', 1])
  })

  it('a machine under critical memory pressure keeps the worker, whose own slot does not count', async () => {
    let strained = true
    const s = await setup(flow(), { out: t => (t.includes('/proc/meminfo') ? `cores: 8\nmemsize: 17179869184\nloadavg: { 0.10 0.10 0.10 }\nmemfree: 90\npressure: ${strained ? 4 : 1}\nMach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 900000.` : undefined) })
    forgetMemory('m1')
    await thrice(s)
    expect((await s.task()).held).toContain('memory pressure critical')
    expect([s.killed, s.lines.length]).toEqual([[], 1])
    strained = false
    forgetMemory('m1')
    await advanceTick(s.deps)
    expect(await s.live()).toMatchObject({ model: STRONG })
    forgetMemory('m1')
  })

  it('one the watchdog found, that a stop could not end, keeps its receipt: ended before the review starts', async () => {
    let refuse = false
    const s = await lostStart(async () => { if (refuse) throw new CoreError('timeout', 'no answer') })
    s.show()
    await watchAgents(s.deps, async () => [], Date.now() + 61_000)
    expect((await s.workers()).at(-1)).toMatchObject({ id: s.late.id, terminal: 'm1/late', pending: s.late.pending })
    refuse = true
    await stopTask(s.deps, 'DM-1', user, 'wait', 'user')
    await resumeTask(s.deps, 'DM-1', 'as-is', user, 'user')
    await advanceTick(s.deps)
    await advanceTick(s.deps)
    expect([s.killed.includes('m1/late'), await reviewers(s)]).toEqual([false, []])
    expect((await s.log()).join()).toContain('could not end the worker (no answer): tried again before anything else starts')
    refuse = false
    await advanceTick(s.deps)
    expect([s.killed.at(-1), (await reviewers(s)).length]).toEqual(['m1/late', 1])
  })

  it('a Codex worker goes on in the one conversation its own Codex writes, else it is kept and the task waits', async () => {
    const a = '0a000000-0000-4000-8000-000000000001', b = '0a000000-0000-4000-8000-000000000002'
    // The processes under its terminal's first one (41), and the conversations each has open.
    const cases: [string[], Record<string, string>][] = [
      [['41 1 codex'], { 41: a }],
      [['41 1 node', '42 41 codex', '43 42 sh'], { 42: a, 43: b }], // npm's launcher
      [['41 1 codex'], {}],
      [['41 1 codex'], { 41: `${a}\n${b}` }],
      [['41 1 codex', '42 41 sh'], { 42: b }], // a command it started has another's open
      [['41 1 sh', '42 41 sh'], { 42: a }], // no Codex seen
    ]
    for (const [i, [procs, open]] of cases.entries()) {
      const ps = procs.map(l => l.split(' ')).map(([pid, ppid, comm]) => `p${pid}\nP${ppid}\ng41\nc${comm}`).join('\n')
      // The newest conversation that read the same instructions file is another's.
      const out = (t: string, args: string[]) => (t === CODEX_OPEN_SCRIPT ? open[args[0]!] ?? '' : t === PROCS_SCRIPT ? ps : t.includes('-mmin') ? b : undefined)
      const s = await setup(flow({ retryWith: { model: 'gpt-strong' } }, { agent: 'codex', model: 'gpt-base', reviewModel: 'gpt-review' }), { out })
      await thrice(s)
      if (i < 2) {
        expect(await s.live()).toMatchObject({ model: 'gpt-strong', session: a })
        expect(s.lines[1]).toContain(a)
        continue
      }
      expect(await s.task()).toMatchObject({ state: 'waiting', waiting: expect.stringContaining('its exact Codex conversation is not known') })
      expect([s.killed, s.lines.length]).toEqual([[], 1])
    }
  })

  it('the Codex of a terminal is the one no other Codex started, and only when it is the only one', () => {
    const ps = (...l: [number, number, string][]) => l.map(([pid, ppid, comm]) => ({ pid, ppid, comm }))
    expect(codexWorker(ps([41, 1, 'node'], [42, 41, '/opt/bin/codex'], [43, 42, 'codex'], [44, 42, 'sh']), 41)).toBe(42)
    expect(codexWorker(ps([41, 1, 'sh'], [42, 41, 'codex'], [43, 41, 'codex']), 41)).toBeUndefined()
    expect(codexWorker(ps([41, 1, 'sh'], [42, 1, 'codex']), 41)).toBeUndefined()
  })

  it('reads the conversation a process writes, not one it only reads', async () => {
    const id = '0a000000-0000-4000-8000-000000000003', f = path.join(dir, `rollout-2026-01-01T00-00-00-${id}.jsonl`)
    await fs.writeFile(f, '{}')
    const hold = async (how: string) => {
      const p = spawn('sh', ['-c', `exec 3${how}"$1"; echo up; read x`, 'sh', f], { stdio: ['pipe', 'pipe', 'ignore'] })
      await once(p.stdout, 'data')
      return p
    }
    const writes = await hold('>>'), reads = await hold('<')
    const read = async (pid: number) => (await promisify(execFile)('sh', ['-c', CODEX_OPEN_SCRIPT, 'sh', String(pid)])).stdout.trim()
    expect([await read(writes.pid!), await read(reads.pid!), await read(process.pid)]).toEqual([id, '', ''])
    writes.kill()
    reads.kill()
  })
})
