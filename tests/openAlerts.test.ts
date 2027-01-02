import { afterEach, expect, it, vi } from 'vitest'
import { askInBatches, closeOpenAlerts } from '../app/utils/openAlerts'
import { alertsOver as over, decisionKey, taskRead, type AlertsOverDeps } from '../server/utils/alertsOver'
import { HerdrError } from '../server/utils/herdr'
import { needsHumanTick } from '../server/utils/pmNeedsHuman'
import { pushSend } from '../server/utils/push'
import { ABOUT_ALERTS_MAX, ABOUT_DECISIONS_MAX, isShownAlert, paneTag, taskTag, type AlertAbout, type ShownAlert, type TaskUpdate } from '../shared/alertAbout'
import { cardOf } from '../shared/pm/board'
import { company } from '../shared/pm/examples'
import { initialState, planSteps } from '../shared/pm/steps'
import type { Task } from '../shared/pm/run'

vi.mock('../server/utils/state', () => ({ alertAgent: () => undefined, alertScreen: () => ({}), askedSince: () => false, terminalGone: async () => false, lastRead: () => 0 }))
vi.mock('../server/utils/pmStore', () => ({ pmStore: () => ({}) }))
vi.mock('../server/utils/push', () => ({ pushSend: vi.fn(async () => 1) }))
vi.mock('../server/utils/pmDecisions', () => ({ openDecisions: async () => [] }))
// What is not given is not known.
const alertsOver = (alerts: ShownAlert[], deps: Partial<AlertsOverDeps>) =>
  over(alerts, { agent: () => undefined, screen: () => ({}), askedSince: () => false, readAt: () => 0, gone: async () => false, decisions: async () => null, task: async () => null, taskRead: () => false, ...deps })
afterEach(() => { vi.unstubAllGlobals() })

// A device's notifications: one per tag, listed as new objects each time, as browsers do.
function device(alerts: (ShownAlert | { tag: string })[]) {
  const shown = new Map(alerts.map(a => [a.tag, 'about' in a ? a.about : undefined]))
  const reg = { getNotifications: async () => [...shown].map(([tag, about]) => ({ tag, data: { url: '/', about }, close: () => { shown.delete(tag) } } as unknown as Notification)) }
  return { shown, reg, tags: () => [...shown.keys()] }
}
const of = (pane: string, about: AlertAbout): ShownAlert => ({ tag: paneTag(pane), about })
const asks = (pane: string, at = 1) => of(pane, { at, kind: 'needs-you' })
const ended = (pane: string, turn: number) => of(pane, { at: 1, kind: 'finished', turn })
const nowhere = () => null
const none = async (list: ShownAlert[]) => list.map(() => false)

it('closes only the notification of the conversation being read, without asking the server about it', async () => {
  const d = device([asks('p1'), ended('p2', 3), { tag: paneTag('p1-older') }, { tag: 'test' }])
  const ask = vi.fn(none)
  await closeOpenAlerts(d.reg, () => 'p1', ask)
  expect(d.tags()).toEqual(['pane-p2', 'pane-p1-older', 'test'])
  expect(ask).toHaveBeenCalledWith([ended('p2', 3)])
})
it('keeps it when the conversation was left while the notifications were listed', async () => {
  const d = device([asks('p1')])
  let reading: string | null = 'p1'
  const closing = closeOpenAlerts(d.reg, () => reading, none)
  reading = 'p2'
  await closing
  expect(d.tags()).toEqual(['pane-p1'])
})
it('closes the one of an agent in a very long folder path', async () => {
  const pane = `core:cwd:${'2f'.repeat(700)}:t1`
  const d = device([asks(pane)])
  await closeOpenAlerts(d.reg, () => pane, none)
  expect(d.tags()).toEqual([])
})
it('closes what the server says is over, and nothing when it does not answer', async () => {
  const d = device([asks('p1'), asks('p2')])
  await expect(closeOpenAlerts(d.reg, nowhere, async () => { throw new Error('offline') })).rejects.toThrow('offline')
  expect(d.tags()).toEqual(['pane-p1', 'pane-p2'])
  await closeOpenAlerts(d.reg, nowhere, async list => list.map(a => a.tag === 'pane-p2'))
  expect(d.tags()).toEqual(['pane-p1'])
})
it('asks about every one, however many are shown and however long their folder paths', async () => {
  const long = 'x'.repeat(3400), last = paneTag(`${long}119`)
  const d = device(Array.from({ length: 120 }, (_, i) => asks(long + i)))
  await closeOpenAlerts(d.reg, nowhere, list => askInBatches(list, async (some) => {
    expect(JSON.stringify({ alerts: some }).length).toBeLessThan(256 * 1024)
    return some.map(a => a.tag === last)
  }))
  expect(d.tags()).toHaveLength(119)
  expect(d.tags()).not.toContain(last)
})
it('closes nothing when one request is not answered for each alert it was asked about', async () => {
  for (const first of [[], [true], undefined, null]) {
    const d = device(Array.from({ length: ABOUT_ALERTS_MAX + 1 }, (_, i) => asks(`p${i + 1}`)))
    await expect(closeOpenAlerts(d.reg, nowhere, list => askInBatches(list, async some => some.length > 1 ? first as boolean[] : [true]))).rejects.toThrow('Invalid answer')
    expect(d.tags()).toHaveLength(ABOUT_ALERTS_MAX + 1)
  }
})
it('keeps a newer notification that replaced one while the server was asked', async () => {
  const d = device([asks('p1', 1)])
  await closeOpenAlerts(d.reg, nowhere, async () => { d.shown.set('pane-p1', asks('p1', 2).about); return [true] })
  expect(d.tags()).toEqual(['pane-p1'])
})

it('an agent\'s question is over once core says it no longer waits, never when core does not say', async () => {
  const over = async (state: string | undefined, kind: 'needs-you' | 'screen' = 'needs-you') =>
    (await alertsOver([of('p', { at: 1, kind })], { agent: () => ({ state: 'live', status: state ? { state } : null }), decisions: async () => { throw new Error('not asked') } }))[0]
  for (const state of ['working', 'idle', 'done']) expect(await over(state)).toBe(true)
  for (const state of ['blocked', 'error', 'unknown', undefined]) expect(await over(state)).toBe(false)
  // Core reports the agent as working, or nothing, all along.
  for (const state of ['working', undefined]) expect(await over(state, 'screen')).toBe(false)
  expect(await alertsOver([asks('gone'), ended('gone', 1)], { agent: () => undefined, decisions: async () => null })).toEqual([false, false])
})
it('a finish is over once that turn is read, not because the agent worked since', async () => {
  const over = async (seen?: string) => (await alertsOver([ended('p', 4)], { agent: () => ({ state: 'live', status: { state: 'working' }, labels: seen === undefined ? {} : { 'herdr.seen': seen } }), decisions: async () => null }))[0]
  expect([await over('4'), await over('5'), await over('3'), await over()]).toEqual([true, true, false, false])
})
it('the grouped decisions are over once none of them waits, not while that is unknown', async () => {
  const alert = { tag: 'pm-decisions', about: { at: 1, decisions: ['one', 'two'].map(decisionKey) } }
  const over = (open: string[] | null) => alertsOver([alert], { agent: () => undefined, decisions: async () => open })
  expect(await over(['two', 'three'])).toEqual([false])
  expect(await over(null)).toEqual([false])
  expect(await over(['three'])).toEqual([true])
})
it('an agent\'s is over once its conversation was read on another device since, not before', async () => {
  const waits = { agent: () => ({ state: 'live', status: { state: 'blocked' } }) }
  const read = async (at: number) => alertsOver([asks('p', 10), of('p', { at: 10, kind: 'screen' })], { ...waits, readAt: pane => pane === 'p' ? at : 0 })
  expect(await read(9)).toEqual([false, false])
  expect(await read(11)).toEqual([true, true])
  expect(await alertsOver([asks('other', 10)], { ...waits, readAt: pane => pane === 'p' ? 11 : 0 })).toEqual([false])
})
it('an agent no longer listed: over only once its own terminal is said to have ended', async () => {
  const gone = vi.fn(async (address: string) => address === 'host-a/t1')
  const about = (terminal?: string) => ({ at: 1, kind: 'finished' as const, turn: 2, ...(terminal ? { terminal } : {}) })
  expect(await alertsOver([of('a', about('host-a/t1')), of('b', about('host-a/t2')), of('c', about())], { gone })).toEqual([true, false, false])
  gone.mockClear()
  await alertsOver([of('a', about('host-a/t1'))], { gone, agent: () => ({ state: 'live', status: { state: 'idle' } }) })
  expect(gone).not.toHaveBeenCalled()
})
it('a question is over once its agent asks another one, pushed or not, and stays while that is not sure', async () => {
  const asked = decisionKey('Allow A?')
  const over = async (kind: 'needs-you' | 'screen', now: { turn?: number, state?: string, screen?: { asks?: string, call?: boolean, input?: boolean }, since?: boolean, call?: true } = {}) =>
    (await alertsOver([of('p', { at: 11, kind, turn: 4, asks: asked, ...(now.call ? { call: true } : {}) })], {
      agent: () => ({ state: 'live', turn: now.turn ?? 4, status: { state: now.state ?? (kind === 'screen' ? 'unknown' : 'blocked') } }),
      screen: () => now.screen ?? {}, askedSince: (_pane, at) => !!now.since && at === 11,
    }))[0]
  for (const kind of ['needs-you', 'screen'] as const) {
    expect(await over(kind, { screen: { asks: asked } })).toBe(false)
    expect(await over(kind)).toBe(false) // its screen could not be read
    expect(await over(kind, { turn: 5, screen: { asks: asked } })).toBe(true)
    expect(await over(kind, { screen: { input: true } })).toBe(true)
    // Another question in the same turn, its push or not.
    const other = decisionKey('Allow B?')
    expect(await over(kind, { screen: { asks: other } })).toBe(true)
    expect(await over(kind, { call: true, screen: { asks: other, call: true } })).toBe(true)
    // The same one, named by its call once the transcript has it, or by its screen again.
    expect(await over(kind, { screen: { asks: other, call: true } })).toBe(false)
    expect(await over(kind, { call: true, screen: { asks: other } })).toBe(false)
  }
  expect(await over('needs-you', { since: true })).toBe(true)
  expect(await over('needs-you', { state: 'unknown' })).toBe(false)
  // An agent that asks in its own words sits at its input field.
  expect(await alertsOver([asks('p')], { agent: () => ({ state: 'live', status: { state: 'blocked' } }), screen: () => ({ input: true }) })).toEqual([false])
})
it('an agent\'s is over once another terminal took its address, or it is labelled as a test', async () => {
  const over = async (agent: object, created: number | undefined = 7) => (await alertsOver([of('p', { at: 1, kind: 'finished', turn: 4, ...(created ? { created } : {}) })], { agent: () => ({ state: 'live', turn: 4, ...agent }) }))[0]
  expect([await over({ created_ms: 7 }), await over({}), await over({ created_ms: 8 }, 0)]).toEqual([false, false, false])
  expect([await over({ created_ms: 8 }), await over({ created_ms: 7, labels: { 'wherdr.test': '1' } })]).toEqual([true, true])
})
it('a task agent\'s finish is over once its task is, also after wherdr stopped the agent', async () => {
  const over = async (t: Task | null) => (await alertsOver([of('p', { at: 1, kind: 'finished', turn: 4, task: 'GH-1' })], { task: async id => id === 'GH-1' ? t : null }))[0]
  expect([await over(task()), await over(null)]).toEqual([false, false])
  for (const t of [task(step({ done: true })), task({ archived: 2 }), task({ closed: { at: 2, by: 'user' } })]) expect(await over(t)).toBe(true)
})
it('an agent lost to a restart, its shell still there, is over', async () => {
  const agent = () => ({ state: 'live', reason: 'server_stop', status: null })
  expect(await alertsOver([of('p', { at: 1, kind: 'needs-you', terminal: 't1' })], { agent })).toEqual([true])
})

const task = (more: Partial<Task> = {}): Task => ({ id: 'GH-1', project: 'GH', title: 'Fix it', description: '', type: 'feature', state: 'working', createdAt: 1, step: { ...initialState(), started: true, at: 1, since: 1 }, ...more } as Task)
const step = (more: object) => ({ step: { ...task().step!, ...more } })
const taskOver = async (kind: 'stall' | 'needs-human' | 'plan', t: Task | null, feature?: Task) =>
  (await alertsOver([{ tag: taskTag(kind, 'GH-1'), about: { at: 10, kind, of: 'x' } }], { task: async id => id === 'GH-1' ? t : feature ?? null }))[0]
it('a stalled task\'s is over once the task moves on, and stays while the same stall stands', async () => {
  const stall = { stall: { cause: 'idle:1:1', reason: 'Idle', since: 2 }, stalls: { 'idle:1:1': { since: 2, handled: 9 } } }
  expect(await taskOver('stall', task(stall))).toBe(false)
  expect(await taskOver('stall', null)).toBe(false) // not known
  for (const t of [task(), task({ ...stall, ...step({ done: true }) }), task({ ...stall, ...step({ yourTurn: { reason: 'user', badge: 'Merge' } }) }), task({ ...stall, state: 'waiting' }),
    task({ ...stall, stopped: { at: 11, by: 'user', why: '' } }), task({ ...stall, archived: 11 }),
    // Sent back to work, then stalled again and handed over later.
    task({ ...stall, stalls: { 'idle:1:1': { since: 2, back: 11 } } }), task({ ...stall, stalls: { 'idle:1:1': { since: 2, handled: 12 } } })]) expect(await taskOver('stall', t)).toBe(true)
})
it('a needs-you-now is over once nobody is needed, and its reminders stand for the same ask', async () => {
  const ask = { needsHuman: { kind: 'login', at: 9, pushed: 1, step: 1 } }
  expect(await taskOver('needs-human', task(ask))).toBe(false)
  expect(await taskOver('needs-human', task({ needsHuman: { ...ask.needsHuman, pushed: 3 } }))).toBe(false)
  for (const t of [task(), task({ ...ask, ...step({ at: 2 }) }), task({ ...ask, ...step({ done: true }) }), task({ ...ask, stopped: { at: 11, by: 'user', why: '' } }),
    task({ needsHuman: { ...ask.needsHuman, at: 11 } })]) expect(await taskOver('needs-human', t)).toBe(true)
})
it('unticked plan lines are over once their feature is closed', async () => {
  const t = task({ feature: 'GH-9', ...step({ done: true }) }), feature = { ...task(), id: 'GH-9' }
  expect(await taskOver('plan', t, feature)).toBe(false)
  expect(await taskOver('plan', t)).toBe(false)
  expect(await taskOver('plan', t, { ...feature, closed: { at: 11, by: 'coordinator' } })).toBe(true)
})
it('a task\'s update read in its sheet closes on every device, never a later one nor another task\'s', async () => {
  vi.stubGlobal('defineApi', (h: unknown) => h)
  vi.stubGlobal('HerdrError', HerdrError)
  const read = (await import('../server/api/push/read.post')).default as unknown as (e: unknown, b: unknown) => Promise<unknown>
  const plan = planSteps(company, { type: 'feature' })
  const shown = (more: Partial<Task>) => cardOf(task({ step: { ...task().step!, told: 1 }, ...more }), plan, [], 3_600_000)
  const stall = (handled?: number) => shown({ idle: 2, stalls: { 'idle:1:1': { since: 2, ...(handled ? { handled } : {}) } } }).told
  const human = (pushed: number) => shown({ needsHuman: { kind: 'login', at: 9, pushed, step: 1 } }).told
  const missed = (at: number) => ({ kind: 'plan', of: String(shown({ planTick: { at, skipped: 'local changes' } }).planMissed!.at) }) as const
  // Nothing was told yet: nothing to read.
  expect([stall(), human(0), shown({ planTick: { at: 9, ticked: ['T1'] } }).planMissed]).toEqual([undefined, undefined, undefined])
  for (const [now, later] of [[stall(9)!, stall(20)!], [human(1)!, human(2)!], [missed(9), missed(20)]] as [TaskUpdate, TaskUpdate][]) {
    const over = async (u: TaskUpdate, id = 'GH-1') => {
      const t = { ...task({ stall: { cause: 'idle:1:1', reason: 'Idle', since: 2 }, stalls: { 'idle:1:1': { since: 2, handled: 9 } } }), ...(u.kind === 'needs-human' ? { needsHuman: { kind: 'login', at: 9, pushed: 1, step: 1 } } : {}) }
      return (await alertsOver([{ tag: taskTag(u.kind, id), about: { at: 11, ...u } }], { taskRead, task: async () => t }))[0]
    }
    expect(await over(now)).toBe(false)
    await read({}, { task: 'GH-1', ...now })
    expect([await over(now), await over(later), await over(now, 'GH-2')]).toEqual([true, false, false])
  }
  for (const body of [null, {}, { task: 'GH-1' }, { task: 'GH-1', kind: 'other', of: '1' }, { task: '', kind: 'plan', of: '1' }, { task: 'GH-1', kind: 'plan', of: 1 }]) await expect(read({}, body)).rejects.toMatchObject({ code: 'bad_input' })
})
it('each reminder of a needs-you-now names what the task\'s sheet then shows', async () => {
  let t = task({ needsHuman: { kind: 'login', at: 0, pushed: 0, step: 1 } })
  const store = { projects: async () => [], tasks: async () => [t], updateTask: async (_id: string, change: (t: Task) => Task | null) => { const next = change(t); if (next) t = next; return next } }
  const seen = new Set<string>()
  for (const min of [0, 5, 15]) {
    vi.mocked(pushSend).mockClear()
    await needsHumanTick(store as never, min * 60_000, undefined, async () => true)
    const { at: _, ...told } = vi.mocked(pushSend).mock.calls[0]![0].about as { at: number } & TaskUpdate
    expect(told).toEqual(cardOf(t, planSteps(company, { type: 'feature' }), []).told)
    seen.add(told.of)
  }
  expect(seen.size).toBe(3)
})
it('takes nothing else for what a notification tells about', () => {
  for (const about of [undefined, null, 'p1', {}, { at: 1 }, { at: 1, kind: 'finished' }, { at: 1, decisions: [] }, { at: 1, decisions: [1] }, { kind: 'needs-you' }]) expect(isShownAlert({ tag: 'pane-p1', about })).toBe(false)
  expect(isShownAlert({ tag: 'test', about: { at: 1, kind: 'needs-you' } })).toBe(false)
  // A task's kind needs that kind's own tag, a terminal a short text.
  expect(isShownAlert({ tag: taskTag('stall', 'GH-1'), about: { at: 1, kind: 'stall', of: '1' } })).toBe(true)
  for (const of of [undefined, '', 1, 'x'.repeat(201)]) expect(isShownAlert({ tag: taskTag('stall', 'GH-1'), about: { at: 1, kind: 'stall', of } })).toBe(false)
  for (const more of [{ asks: 'Allow A?' }, { call: 'x' }, { turn: 'x' }, { created: null }]) expect(isShownAlert({ tag: 'pane-p1', about: { at: 1, kind: 'needs-you', ...more } })).toBe(false)
  for (const tag of ['pane-p1', taskTag('plan', 'GH-1'), taskTag('stall', '')]) expect(isShownAlert({ tag, about: { at: 1, kind: 'stall', of: '1' } })).toBe(false)
  for (const terminal of [1, null, 'x'.repeat(301)]) expect(isShownAlert({ tag: 'pane-p1', about: { at: 1, kind: 'needs-you', terminal } })).toBe(false)
})
it('the server refuses a null, malformed or oversized body as bad input (a 400)', async () => {
  vi.stubGlobal('defineApi', (h: unknown) => h)
  vi.stubGlobal('HerdrError', HerdrError)
  const over = (await import('../server/api/push/over.post')).default as unknown as (e: unknown, b: unknown) => Promise<unknown>
  const key = decisionKey('one'), grouped = (decisions: string[]) => ({ alerts: [{ tag: 'pm-decisions', about: { at: 1, decisions } }] })
  expect(await over({}, grouped([key]))).toEqual({ over: [true] })
  for (const body of [null, [], 'x', {}, { alerts: [null] }, { alerts: Array(ABOUT_ALERTS_MAX + 1).fill(asks('p')) }, { alerts: [asks('x'.repeat(5000))] },
    { alerts: [{ ...asks('p'), about: { at: 1, kind: 'needs-you', decisions: null } }] }, { alerts: [{ ...asks('p'), about: { at: 1, kind: 'needs-you', decisions: [key] } }] },
    grouped([key.repeat(100)]), grouped(Array(ABOUT_DECISIONS_MAX + 1).fill(key))]) await expect(over({}, body)).rejects.toMatchObject({ code: 'bad_input' })
})
