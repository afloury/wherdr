import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { github } from '../shared/pm/examples'
import { planSteps, type StepState } from '../shared/pm/steps'
import { stallOf, IDLE_WAIT_MS } from '../shared/pm/blocked'
import { cardOf, toHandle } from '../shared/pm/board'
import { needsHumanDue, parseNeedsHuman } from '../shared/pm/needsHuman'
import type { Task } from '../shared/pm/run'
import { needsHumanDone, needsHumanTick } from '../server/utils/pmNeedsHuman'
import { createPmStore } from '../server/utils/pmStore'

const pushSend = vi.hoisted(() => vi.fn(async (_: unknown) => 1))
vi.mock('../server/utils/push', () => ({ pushSend }))

const plan = planSteps(github, { type: 'simple' })
const at = (i: number): StepState => ({ at: i, started: true, since: 1000, proofs: {}, rounds: {} })
const task = (more: Partial<Task> = {}): Task =>
  ({ id: 'CO-1', project: 'CO', title: 'T', description: '', type: 'simple', state: 'working', step: at(1), createdAt: 1, ...more })
const MIN = 60_000
// The store's updateTask over a test's own rows.
const updater = (get: (id: string) => Task, save: (t: Task) => void) =>
  async (id: string, change: (t: Task) => Task | null) => { const next = change(get(id)); if (next) save(next); return next }

it('reads the kind and url a worker says, and clear', () => {
  expect(parseNeedsHuman('needs-human: passkey https://example.com/login')).toEqual({ kind: 'passkey', url: 'https://example.com/login' })
  expect(parseNeedsHuman('needs-human: 2fa')).toEqual({ kind: '2fa' })
  expect(parseNeedsHuman('needs-human: clear')).toBe('clear')
  expect(parseNeedsHuman('needs-human:')).toBeUndefined()
})

it('is due at once, again 5 and 15 min after the first, then never', () => {
  const n = (pushed: number) => ({ kind: 'login', at: 1000, pushed })
  expect([0, 5 * MIN - 1].map(d => needsHumanDue(n(0), 1000 + d))).toEqual([true, true])
  expect([needsHumanDue(n(1), 1000 + 5 * MIN - 1), needsHumanDue(n(1), 1000 + 5 * MIN)]).toEqual([false, true])
  expect([needsHumanDue(n(2), 1000 + 15 * MIN - 1), needsHumanDue(n(2), 1000 + 15 * MIN)]).toEqual([false, true])
  expect(needsHumanDue(n(3), 1000 + 99 * MIN)).toBe(false)
})

it('puts the task in the user\'s turn with a Needs you now row, until it is done or stopped', () => {
  const t = task({ needsHuman: { kind: 'login', url: 'https://example.com/login', at: 5, pushed: 1, step: 1 } })
  const card = cardOf(t, plan, [])
  expect(card.yourTurn).toBe('Needs you now: login https://example.com/login')
  expect(toHandle([card])[0]!.needsHuman).toEqual({ kind: 'login', url: 'https://example.com/login', at: 5 })
  expect(cardOf({ ...t, stopped: { by: 'user', why: 'x', at: 1 } }, plan, []).needsHuman).toBeUndefined()
  expect(cardOf({ ...t, step: { ...at(5), done: true } }, plan, []).needsHuman).toBeUndefined()
})

it('pushes the user each time it is due, once per slot, and drops a finished task\'s ask', async () => {
  const saved = new Map<string, Task>()
  const all = [task({ needsHuman: { kind: 'login', at: 0, pushed: 0, step: 1 } }), task({ id: 'CO-2', needsHuman: { kind: 'pay', at: 0, pushed: 0, step: 5 }, step: { ...at(5), done: true } })]
  const store = {
    projects: async () => [], tasks: async () => all.map(t => saved.get(t.id) ?? t),
    updateTask: updater(id => saved.get(id) ?? all.find(t => t.id === id)!, (t) => { saved.set(t.id, t) }),
  }
  const sent: string[] = []
  const notify = async (t: Task, n: { pushed: number }, _s: string, again: boolean) => { sent.push(`${t.id}:${n.pushed}:${again}`); return 1 }
  const run = (now: number) => needsHumanTick(store as never, now, notify as never)
  await run(0); await run(MIN); await run(5 * MIN); await run(15 * MIN); await run(60 * MIN)
  expect(sent).toEqual(['CO-1:0:false', 'CO-1:1:true', 'CO-1:2:true'])
  expect(saved.get('CO-2')!.needsHuman).toBeUndefined()
})

it('titles its detailed push with the task and what the person must do, its link left in the app', async () => {
  for (const [kind, pushed, need] of [['login', 0, 'Log in'], ['LOGIN', 1, 'Log in (again)'], ['signature', 0, 'Needs you now: signature']] as const) {
    let t = task({ needsHuman: { kind, url: 'https://example.com/login?code=1', at: 0, pushed, step: 1 } })
    const store = { projects: async () => [], tasks: async () => [t], updateTask: updater(() => t, (x) => { t = x }) }
    await needsHumanTick(store as never, 5 * MIN, undefined, async () => true)
    expect(pushSend).toHaveBeenLastCalledWith(expect.objectContaining({ title: `CO-1 needs you now${pushed ? ' (again)' : ''}`, body: `T: ${kind} https://example.com/login?code=1`, detailed: { title: `CO-1: ${need}`, body: 'T' } }))
  }
})

it('is not the step\'s stall: a task that waits for the person is left alone like a parked one', () => {
  const t = task({ idle: 0, step: { ...at(1), told: 1000 } })
  const late = 1000 + IDLE_WAIT_MS + 1
  expect(stallOf(t, plan, late)).toBeDefined()
  expect(stallOf({ ...t, needsHuman: { kind: 'login', at: 5, pushed: 1, step: 1 } }, plan, late)).toBeUndefined()
})

it('ends with its step: the card and the tick drop an ask said in an earlier step', async () => {
  const t = task({ step: at(2), needsHuman: { kind: 'login', at: 5, pushed: 1, step: 1 } })
  const card = cardOf(t, plan, [])
  expect(card.needsHuman).toBeUndefined()
  expect(card.yourTurn).toBeUndefined()
  const saved = new Map<string, Task>()
  const store = { projects: async () => [], tasks: async () => [t], updateTask: updater(() => t, (x) => { saved.set(x.id, x) }) }
  await needsHumanTick(store as never, 99 * MIN, (async () => 1) as never)
  expect(saved.get('CO-1')!.needsHuman).toBeUndefined()
})

// The engine runs on its own timer: what it records during this pass stays.
it('keeps a report recorded during the pass, and pushes no ask cleared meanwhile', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-needs-'))
  try {
    const store = createPmStore(dir)
    await store.setEnabled(true)
    const ask = { kind: 'login', at: 0, pushed: 0, step: 1 }
    const sent: string[] = []
    const run = (change: (t: Task) => Task) => needsHumanTick(store, 0, async (t) => { sent.push(t.id); return 1 },
      async (t) => { await store.updateTask(t.id, change, { by: 'worker claude opus', text: 'work: reported' }); return true })
    await store.saveTask(task({ needsHuman: ask }))
    await run(t => ({ ...t, step: { ...t.step!, proofs: { work: { report: 'Done' } } } }))
    const kept = (await store.task('CO-1'))!
    expect(kept.step!.proofs.work).toEqual({ report: 'Done' })
    expect(kept.log!.at(-1)!.text).toBe('work: reported')
    expect(kept.needsHuman).toMatchObject({ pushed: 1, told: true })
    expect(sent).toEqual(['CO-1'])

    await store.saveTask(task({ needsHuman: ask }))
    await run(t => ({ ...t, needsHuman: undefined }))
    expect((await store.task('CO-1'))!.needsHuman).toBeUndefined()
    expect(sent).toEqual(['CO-1'])
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})

it('two passes at once push a due ask once', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-needs-'))
  try {
    const store = createPmStore(dir)
    await store.setEnabled(true)
    await store.saveTask(task({ needsHuman: { kind: 'login', at: 0, pushed: 0, step: 1 } }))
    let sent = 0, reading = 0, go = () => {}
    const both = new Promise<void>((resolve) => { go = resolve })
    // Each has read the same due ask before either notes its push.
    const tick = () => needsHumanTick(store, 0, async () => ++sent, async () => { if (++reading === 2) go(); await both; return true })
    await Promise.all([tick(), tick()])
    expect(sent).toBe(1)
    expect((await store.task('CO-1'))!.needsHuman).toMatchObject({ pushed: 1, told: true })
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})

it('Done, go on clears the ask and tells the running worker, keeping what changed while it sends', async () => {
  let cur = task({ run: 'r1', needsHuman: { kind: 'login', url: 'https://example.com', at: 5, pushed: 1, step: 1 } })
  const sent: unknown[] = []
  const store = {
    projects: async () => [], task: async () => cur, runs: async () => [{ id: 'r1', terminal: 'w1', state: 'running' }],
    updateTask: async (_id: string, change: (t: Task) => Task | null) => { const next = change(cur); if (next) cur = next; return next },
  }
  // A Stop saved while the message is on its way stays.
  const call = async (_m: string, p: unknown) => { sent.push(p); cur = { ...cur, stopped: { by: 'user', why: 'Stop', at: 2 } as never } }
  const out = await needsHumanDone({ store, call } as never, 'CO-1')
  expect([out.needsHuman, out.stopped]).toEqual([undefined, { by: 'user', why: 'Stop', at: 2 }])
  expect(sent).toEqual([{ terminal: 'w1', text: 'I did it: login. Go on.' }])
  await expect(needsHumanDone({ store, call: async () => {} } as never, 'CO-1')).rejects.toThrow('no longer needs a person')
  // A new ask said while it sends is not the one ended.
  cur = task({ run: 'r1', needsHuman: { kind: 'login', at: 5, pushed: 1, step: 1 } })
  const asks = async () => { cur = { ...cur, needsHuman: { kind: 'payment', at: 9, pushed: 0, step: 1 } } }
  expect((await needsHumanDone({ store, call: asks } as never, 'CO-1')).needsHuman?.kind).toBe('payment')
})
