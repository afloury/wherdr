import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { github } from '../shared/pm/examples'
import { handToAgent } from '../shared/pm/release'
import { taskPlan } from '../shared/pm/run'
import { blockOf, escalation, noteFix } from '../shared/pm/selfFix'
import { actionShell } from '../server/utils/pmActions'
import type { PmLaunchDeps } from '../server/utils/pmLaunch'
import { noteStall } from '../server/utils/pmStall'
import { initialState } from '../shared/pm/steps'
import { createPmStore, type PmStore } from '../server/utils/pmStore'
import { wakeTick, type WakeDeps } from '../server/utils/pmWakes'
import { decisions, decisionsTick, resetDecisionsTold } from '../server/utils/pmDecisions'
import { TRIAGE_MS } from '../shared/pm/triage'

let dir: string
let store: PmStore
const notify = vi.fn(async (_payload: { body: string }) => 1)
const tick = () => decisionsTick(store, notify, async () => true)
const failure = { ...initialState(), started: true, at: 2, since: 100, yourTurn: { reason: 'action' as const, badge: 'Open PR failed', error: 'Checks failed' } }

beforeEach(async () => {
  vi.stubEnv('WHERDR_COORDINATOR_FIRST', '1')
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-triage-'))
  store = createPmStore(dir)
  await store.setEnabled(true)
  await store.saveTemplate(github)
  await fs.writeFile(store.files.projects, JSON.stringify({ v: 1, projects: [
    { key: 'GH', name: 'Example', machine: 'm1', path: '/src/example', template: github.id, addedAt: 1 },
  ] }))
  resetDecisionsTold()
  notify.mockClear()
  await tick()
})
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  resetDecisionsTold()
  await fs.rm(dir, { recursive: true, force: true })
})

async function failed(owner = true, step = failure) {
  if (owner) await store.saveCoordinator({ project: 'GH', tokenHash: '', terminal: 'm1/t1' })
  const task = await store.addTask({ project: 'GH', title: 'Build', type: 'simple' })
  return store.saveTask({ ...task, state: 'working', step })
}

async function wake(id: string) {
  const call = vi.fn(async (method: string) => method === 'terminal.get' ? { state: 'live', status: 'idle' } : {})
  await wakeTick({ store, call, machines: () => [], panes: () => [] } as unknown as WakeDeps)
  expect(call).toHaveBeenCalledWith('terminal.send', expect.objectContaining({
    terminal: 'm1/t1', text: expect.stringContaining(`Engine: ${id}, wake `),
  }), expect.any(Number))
  return (await store.task(id))!
}

it('shows failures immediately by default and never takes an existing decision back', async () => {
  vi.stubEnv('WHERDR_COORDINATOR_FIRST', undefined)
  const task = await failed()
  await tick()
  expect(notify).toHaveBeenCalledTimes(1)
  vi.stubEnv('WHERDR_COORDINATOR_FIRST', '1')
  await store.logTask(task, 'engine', 'checked status')
  expect((await decisions(store))[0]?.text).toBe('Open PR failed')
})

it('keeps the original deadline across a restart and pushes once even when the first tick is late', async () => {
  const t = await failed()
  const end = t.triage!.since + TRIAGE_MS
  const clock = vi.spyOn(Date, 'now').mockReturnValue(end - 1)
  await store.logTask(t, 'engine', 'checked status')
  await tick()
  expect(await decisions(store)).toEqual([])
  expect(notify).not.toHaveBeenCalled()
  store = createPmStore(dir)
  resetDecisionsTold()
  clock.mockReturnValue(end)
  await tick()
  expect((await decisions(store))[0]?.text).toContain('did not answer')
  expect(notify.mock.lastCall?.[0].body).toContain('did not answer')
  resetDecisionsTold()
  await tick()
  expect(notify).toHaveBeenCalledTimes(1)
})

it.each([
  'connection timed out',
  'push: rejected (non-fast-forward)',
  'github.pr was interrupted before its result was known: check by hand, then try again',
])('keeps the first deadline and lets the coordinator respond across engine retries: %s', async (error) => {
  const step = { ...failure, yourTurn: { ...failure.yourTurn, badge: `Open PR failed: ${error}`, error } }
  let task = await failed(true, step)
  const { id, since } = task.triage!
  const clock = vi.spyOn(Date, 'now')
  for (const queued of [false, true]) {
    clock.mockReturnValue(since + (queued ? 120_000 : 60_000))
    const block = blockOf(task)
    const retry = await store.saveTask({
      ...task, step: { ...step, yourTurn: undefined, acting: true },
      selfFix: block && noteFix(task, block, Date.now(), 'retry'),
    })
    expect(retry.triage).toMatchObject({ id, since })
    expect(retry.triage?.resolved).toBeFalsy()
    await tick()
    task = await store.saveTask({ ...retry, step })
    await tick()
    expect(notify).not.toHaveBeenCalled()
    expect(await decisions(store)).toEqual([])
    expect(task.triage).toMatchObject({ id, since })
    expect(!!task.triage?.queued).toBe(queued)
    if (!queued) task = await wake(task.id)
  }
  clock.mockReturnValue(since + TRIAGE_MS)
  await tick()
  expect(notify).toHaveBeenCalledTimes(1)
  expect(notify.mock.lastCall?.[0].body).toContain('did not answer')
})

it('keeps a single user decision if the deadline passes during a retry and the step is renumbered', async () => {
  const task = await failed()
  const end = task.triage!.since + TRIAGE_MS
  const clock = vi.spyOn(Date, 'now').mockReturnValue(end - 1)
  await store.saveTask({ ...task, step: { ...failure, acting: true, yourTurn: undefined } })
  clock.mockReturnValue(end)
  await store.updateTask(task.id, t => t)
  await tick()
  expect((await decisions(store))[0]?.text).toContain('did not answer')
  await store.updateTask(task.id, t => ({ ...t, step: { ...failure, at: 1 } }))
  await tick()
  expect((await decisions(store))[0]?.text).toContain('did not answer')
  expect(notify).toHaveBeenCalledTimes(1)
})

it('hands a repeated failure straight to the user after the coordinator sent a worker to fix it', async () => {
  const t = await wake((await failed()).id)
  const retry = await store.saveTask({ ...t, step: handToAgent(failure, 'fix checks', undefined, Date.now()) })
  await tick()
  expect(await decisions(store)).toEqual([])
  expect(notify).not.toHaveBeenCalled()
  await store.saveTask({ ...retry, step: failure })
  await tick()
  expect(notify.mock.lastCall?.[0].body).toContain('same failure')
  expect((await decisions(store))[0]?.failed).toBe(true)
})

it('keeps a handoff visible as failure kinds alternate in one visit', async () => {
  const task = await wake((await failed()).id)
  const released = 'Please pick a branch.'
  await store.saveTask({ ...task, triage: { ...task.triage!, released } })
  await tick()
  const [decision] = await decisions(store)
  expect(decision?.text).toContain(released)
  for (const waiting of [true, false, true]) {
    const next = await store.saveTask(waiting
      ? { ...task, state: 'waiting', waiting: 'Worker failed', step: { ...failure, yourTurn: undefined } }
      : task)
    await tick()
    expect(await decisions(store)).toMatchObject([{ id: decision!.id, text: expect.stringContaining(released) }])
    expect(next.triage).toMatchObject({ queued: true, since: task.triage!.since })
  }
  expect(notify).toHaveBeenCalledTimes(1)
})

it('sends a second red commit straight to the user after recovery in one visit', async () => {
  const start = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  await store.saveCoordinator({ project: 'GH', tokenHash: '', terminal: 'm1/t1' })
  const task = await store.addTask({ project: 'GH', title: 'Build', type: 'simple' })
  let current = await store.saveTask({ ...task, state: 'working', step: { ...failure, yourTurn: undefined } })
  const plan = taskPlan(github, current)
  const deps = { store, call: vi.fn(async () => ({ code: 0, stdout: '' })) } as unknown as PmLaunchDeps
  const stall = async (minute: number) => {
    const now = start + minute * 60_000
    clock.mockReturnValue(now)
    current = (await noteStall(deps, current, plan, [], '', actionShell(deps, 'm1'), now, async () => 0))!
    if (escalation(current, now))
      current = await store.saveTask({ ...current, selfFix: { ...current.selfFix!, woke: now } })
  }
  for (const [head, minute] of [['aaa1111', 0], ['bbb2222', 45]] as const) {
    current = await store.saveTask({ ...current, ci: { head, red: true }, mech: { [`red:${head}`]: Date.now() } })
    await stall(minute)
    expect(await decisions(store)).toEqual([])
    for (const elapsed of [10, 20, 30]) await stall(minute + elapsed)
    if (!minute) {
      expect(current.triage?.since).toBe(Date.now())
      expect(await decisions(store)).toEqual([])
      await stall(45)
      await tick()
      current = (await store.task(task.id))!
      expect((await decisions(store))[0]?.text).toContain('did not answer')
    }
  }
  await tick()
  expect((await decisions(store))[0]?.failed).toBe(true)
  expect(notify).toHaveBeenCalledTimes(2)
})

it('gives a new visit to the same step its own deadline', async () => {
  const task = await failed()
  const now = task.triage!.since + TRIAGE_MS
  vi.spyOn(Date, 'now').mockReturnValue(now)
  await tick()
  expect(await decisions(store)).toHaveLength(1)
  const next = await store.saveTask({ ...task, step: { ...failure, since: now } })
  expect(next.triage?.since).toBe(now)
  expect(await decisions(store)).toEqual([])
})

it('does not hide the failure when there is no coordinator', async () => {
  await failed(false)
  await tick()
  expect(notify.mock.lastCall?.[0].body).toContain('no coordinator')
  expect(await decisions(store)).toHaveLength(1)
})

it('keeps a handoff through stale saves and sends the explanation', async () => {
  const task = await failed()
  const released = 'Please choose a target branch.'
  await store.updateTask(task.id, t => ({ ...t, triage: { ...t.triage!, released } }))
  await store.saveTask({ ...task, title: 'Build again' })
  await tick()
  expect((await decisions(store))[0]?.text).toContain(released)
  expect(notify.mock.lastCall?.[0].body).toContain(released)
})

it('shows approval and protected actions immediately, even in the same step', async () => {
  const task = await failed()
  await store.saveTask({ ...task, step: { ...failure, yourTurn: { reason: 'user', badge: 'Approve' } } })
  await tick()
  expect((await decisions(store))[0]?.text).toBe('Approve')
  await store.saveTask({ ...task, step: { ...failure, yourTurn: { reason: 'action', badge: 'Merge', error: 'main is protected: only you may merge into it' } } })
  await tick()
  expect(notify).toHaveBeenCalledTimes(2)
})

it.each(['question', 'permission', 'auth'] as const)('leaves an agent %s with the user', async (waitKind) => {
  const task = await failed()
  await store.saveTask({ ...task, state: 'waiting', waitKind, waiting: 'Please respond', waitAt: 1,
    step: { ...failure, yourTurn: undefined } })
  expect(await decisions(store)).toMatchObject([{ group: 'agent', kind: waitKind, text: 'Please respond' }])
})

it('holds an exhausted step without an action, then notifies on timeout', async () => {
  const task = await failed()
  const stuck = await store.saveTask({ ...task, state: 'waiting', waiting: 'The worker could not start', step: { ...failure, at: 1, since: 200, yourTurn: undefined } })
  await tick()
  expect(await decisions(store)).toEqual([])
  expect(stuck.stateRan?.waits).toBeUndefined()
  vi.spyOn(Date, 'now').mockReturnValue(stuck.triage!.since + TRIAGE_MS)
  await tick()
  expect((await store.task(stuck.id))?.stateRan?.waits).toBe(Date.now())
  expect(notify.mock.lastCall?.[0].body).toContain('did not answer')
})
