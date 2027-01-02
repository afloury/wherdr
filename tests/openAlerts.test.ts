import { afterEach, expect, it, vi } from 'vitest'
import { askInBatches, closeOpenAlerts } from '../app/utils/openAlerts'
import { alertsOver as over, decisionKey, type AlertsOverDeps } from '../server/utils/alertsOver'
import { HerdrError } from '../server/utils/herdr'
import { ABOUT_ALERTS_MAX, ABOUT_DECISIONS_MAX, isShownAlert, paneTag, taskTag, type AlertAbout, type ShownAlert } from '../shared/alertAbout'
import { initialState } from '../shared/pm/steps'
import type { Task } from '../shared/pm/run'

vi.mock('../server/utils/state', () => ({ alertAgent: () => undefined, alertInventory: async () => null, lastRead: () => 0 }))
vi.mock('../server/utils/pmStore', () => ({ pmStore: () => ({}) }))
vi.mock('../server/utils/pmDecisions', () => ({ openDecisions: async () => [] }))
// What is not given is not known.
const alertsOver = (alerts: ShownAlert[], deps: Partial<AlertsOverDeps>) =>
  over(alerts, { agent: () => undefined, readAt: () => 0, inventory: async () => null, decisions: async () => null, task: async () => null, ...deps })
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
it('an ended agent\'s is over only when its machine answers and no longer runs it', async () => {
  const list = (state: string, terminals: object[] = []) => ({ machines: [{ name: 'host-a', state }], terminals }) as Awaited<ReturnType<AlertsOverDeps['inventory']>>
  const gone = async (terminal: string | undefined, inventory: Awaited<ReturnType<AlertsOverDeps['inventory']>>) =>
    (await alertsOver([of('p', { at: 1, kind: 'needs-you', ...(terminal ? { terminal } : {}) })], { inventory: async () => inventory }))[0]
  expect(await gone('host-a/t1', list('connected'))).toBe(true)
  expect(await gone('host-a/t1', list('connected', [{ address: 'host-a/t1', state: 'finished' }]))).toBe(true)
  expect(await gone('t1', list('offline'))).toBe(true) // on wherdr's own machine
  expect(await gone('host-a/t1', list('connected', [{ address: 'host-a/t1', state: 'live' }]))).toBe(false)
  expect(await gone('host-a/t1', list('offline'))).toBe(false)
  expect(await gone('host-b/t1', list('connected'))).toBe(false)
  expect(await gone('host-a/t1', null)).toBe(false)
  expect(await gone(undefined, list('connected'))).toBe(false)
})
it('asks for the terminals once for all, and only for an agent not listed', async () => {
  const inventory = vi.fn(async () => ({ machines: [], terminals: [] }))
  const about = { at: 1, kind: 'finished' as const, turn: 2, terminal: 't1' }
  expect(await alertsOver([of('a', about), of('b', about)], { inventory })).toEqual([true, true])
  expect(inventory).toHaveBeenCalledTimes(1)
  await alertsOver([of('a', about)], { inventory, agent: () => ({ state: 'live', status: { state: 'idle' } }) })
  expect(inventory).toHaveBeenCalledTimes(1)
})
it('an agent lost to a restart, its shell still there, is over', async () => {
  const agent = () => ({ state: 'live', reason: 'server_stop', status: null })
  expect(await alertsOver([of('p', { at: 1, kind: 'needs-you', terminal: 't1' })], { agent })).toEqual([true])
})

const task = (more: Partial<Task> = {}): Task => ({ id: 'GH-1', project: 'GH', title: 'Fix it', description: '', type: 'feature', state: 'working', createdAt: 1, step: { ...initialState(), started: true, at: 1, since: 1 }, ...more } as Task)
const step = (more: object) => ({ step: { ...task().step!, ...more } })
const taskOver = async (kind: 'stall' | 'needs-human' | 'plan', t: Task | null, feature?: Task) =>
  (await alertsOver([{ tag: taskTag(kind, 'GH-1'), about: { at: 10, kind } }], { task: async id => id === 'GH-1' ? t : feature ?? null }))[0]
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
it('takes nothing else for what a notification tells about', () => {
  for (const about of [undefined, null, 'p1', {}, { at: 1 }, { at: 1, kind: 'finished' }, { at: 1, decisions: [] }, { at: 1, decisions: [1] }, { kind: 'needs-you' }]) expect(isShownAlert({ tag: 'pane-p1', about })).toBe(false)
  expect(isShownAlert({ tag: 'test', about: { at: 1, kind: 'needs-you' } })).toBe(false)
  // A task's kind needs that kind's own tag, a terminal a short text.
  expect(isShownAlert({ tag: taskTag('stall', 'GH-1'), about: { at: 1, kind: 'stall' } })).toBe(true)
  for (const tag of ['pane-p1', taskTag('plan', 'GH-1'), taskTag('stall', '')]) expect(isShownAlert({ tag, about: { at: 1, kind: 'stall' } })).toBe(false)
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
