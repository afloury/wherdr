import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { bindFunction } from './stateFunction'
import type { NotificationEvent } from '../shared/notificationRules'
import { paneTag } from '../shared/alertAbout'
import { alertsOver, promptAsks } from '../server/utils/alertsOver'
import { CoreError } from '../server/utils/core'
import { lostToRestart, REQUEST_LABEL, seenTurn, TEST_LABEL } from '../shared/coreInventory'
import { SPACE_LABEL, TAB_LABEL, WHERDR_TAB_LABEL } from '../shared/coreLayout'
import { LABEL } from '../shared/pm/run'
import { taskFinishOver, type Finish } from '../server/utils/pmFinish'

const source = readFileSync('server/utils/state.ts', 'utf8')
function coreDelivery(opts: { viewed?: boolean, allowed?: boolean, taskAgent?: boolean, coordinator?: { target: string, name: string }, finish?: Finish | null, types?: NotificationEvent[], turn?: number, core?: string, labels?: Record<string, string>, readAt?: number, test?: boolean, created?: number, reason?: string, asks?: string, listed?: boolean, unlisted?: object | 'gone' | null, task?: object, identity?: string, screenAge?: number } = {}) {
  const pane = { ...(opts.asks ? { prompt: { question: opts.asks, identity: opts.identity } } : {}), id: 'w1:p1', coreAddress: 'm/t1', machine: 'k', workspace: 'w1', agent: 'claude', status: 'blocked', title: 'Example' }
  const pushSend = vi.fn(async () => 1), holdFinish = vi.fn(), asksNotTold = vi.fn(async () => {})
  const notify = bindFunction(source, 'notifyCorePane', {
    notificationAllowed: async (e: NotificationEvent) => opts.types?.includes(e) ?? opts.allowed ?? true, isViewed: () => opts.viewed ?? false, notificationTitle: (s: string) => s,
    state: { workspaces: [{ id: 'w1', label: 'demo' }], panes: [pane], machines: [{ key: 'k', label: 'laptop' }, { key: '', label: 'Local' }] },
    isTaskAgent: async () => opts.taskAgent ?? false, coordinatorAt: async () => opts.coordinator,
    agentLabel: () => 'Claude', agentNotificationTitle: (kind: string, who: string) => ({ title: `${who} ${kind}`, titleFr: '' }), pushSend, log: () => {},
    finishOf: async () => opts.finish === undefined ? { event: 'finished' } : opts.finish, holdFinish, asksNotTold, pmStore: () => ({ task: async () => opts.task ?? null }), paneTag, seenTurn, lastRead: () => opts.readAt ?? 0, isTestTerminal: async () => opts.test ?? false,
    promptAsks, taskFinishOver, lostToRestart, unlisted: async () => opts.unlisted ?? null,
    NOTIFY_SETTLE_MS: 4000, coreScreens: () => ({ readAt: () => Date.now() - (opts.screenAge ?? 0) }),
    coreSession: { get: () => opts.listed === false ? undefined : { state: 'live', reason: opts.reason, created_ms: opts.created, turn: opts.turn, labels: opts.labels, status: { state: opts.core ?? 'blocked' } } }, lastSaid: async () => '',
  })
  return { notify, pushSend, holdFinish, asksNotTold }
}
it('pushes a core agent alert to every device, naming its machine', async () => {
  const d = coreDelivery()
  await d.notify('m/t1', 'needs-you')
  expect(d.pushSend).toHaveBeenCalledWith(expect.objectContaining({ title: 'laptop · Claude blocked', tag: 'pane-w1:p1', body: 'demo · Example' }))
})
it('says what it tells about: a question of core\'s or only of its screen, or the turn that ended, also held', async () => {
  for (const [core, kind] of [['blocked', 'needs-you'], ['error', 'needs-you'], ['working', 'screen'], ['unknown', 'screen']] as const) {
    const d = coreDelivery({ core, turn: 4, created: 7, asks: 'Allow A?' })
    await d.notify('m/t1', 'needs-you')
    // Its words are not in it: a private notification carries it too.
    expect(d.pushSend).toHaveBeenLastCalledWith(expect.objectContaining({ about: { at: expect.any(Number), kind, turn: 4, created: 7, ...promptAsks({ question: 'Allow A?' }), terminal: 'm/t1' } }))
  }
  // Read before this wait began, its screen may show the question before.
  for (const [screenAge, call] of [[1000, true], [4500, undefined]] as const) {
    const d = coreDelivery({ core: 'blocked', turn: 4, asks: 'Allow A?', identity: 'call:1', screenAge })
    await d.notify('m/t1', 'needs-you')
    const about = (d.pushSend.mock.calls as unknown as [{ about: { asks?: string, call?: true } }][])[0]![0].about
    expect([about.asks !== undefined, about.call]).toEqual([screenAge === 1000, call])
  }
  const held = coreDelivery({ turn: 4, core: 'idle', finish: { event: 'task-finished', task: 'CO-1' } })
  await held.notify('m/t1', 'finished')
  await held.holdFinish.mock.calls[0]![1]()
  expect(held.pushSend).toHaveBeenCalledWith(expect.objectContaining({ about: { at: expect.any(Number), kind: 'finished', turn: 4, task: 'CO-1' } }))
})
it('a held finish is not sent once its task is over, or its agent ended, was replaced, became a test or went on', async () => {
  // Not listed (its machine's list is late), and told of by herdr-core itself: the same rules.
  const alone = (more: object) => ({ listed: false, unlisted: { state: 'live', turn: 4, created_ms: 7, status: { state: 'idle' }, ...more } })
  for (const [meanwhile, sent] of [
    [{}, 1], [{ core: 'done' }, 1], [{ task: { step: {} } }, 1],
    [{ listed: false }, 1], // not listed, and not said to have ended: a machine slow to answer
    [alone({}), 1], [alone({ turn: 5 }), 0], [alone({ status: { state: 'working' } }), 0], [alone({ created_ms: 8 }), 0], [alone({ labels: { 'herdr.seen': '4' } }), 0],
    [{ ...alone({}), test: true }, 0],
    [{ listed: false, unlisted: 'gone' }, 0], [{ created: 8 }, 0], [{ reason: 'server_stop' }, 0], [{ test: true }, 0], [{ turn: 5 }, 0], [{ core: 'working' }, 0], [{ core: 'blocked' }, 0],
    [{ task: { step: { done: true } } }, 0], [{ task: { closed: { at: 1 } } }, 0], [{ task: { archived: 1 } }, 0],
  ] as const) {
    const opts = { turn: 4, core: 'idle', created: 7, finish: { event: 'task-finished', task: 'CO-1' } as Finish }
    const held = coreDelivery(opts)
    await held.notify('m/t1', 'finished')
    Object.assign(opts, meanwhile)
    await held.holdFinish.mock.calls[0]![1]()
    expect(held.pushSend, JSON.stringify(meanwhile)).toHaveBeenCalledTimes(sent)
  }
})
it('a terminal has ended only when herdr-core says so of it: never on no answer, nor while its machine is away', async () => {
  const ask = async (answer: () => unknown, { address = 'host-a/t1', status = 'online', connected = true } = {}) =>
    bindFunction(source, 'unlisted', { CoreError, coreSession: { connected }, state: { ok: true, machines: [{ key: '', label: 'Local', local: true, status: 'online' }, { key: 'a', label: 'host-a', status }] }, hcCall: async () => answer() })(address)
  const gone = async (...args: Parameters<typeof ask>) => await ask(...args) === 'gone'
  const fail = (kind: string) => () => { throw new CoreError(kind, kind) }
  expect(await ask(() => ({ state: 'live', turn: 5 }))).toEqual({ state: 'live', turn: 5 })
  expect([await gone(fail('not_found')), await gone(() => ({ state: 'finished' })), await gone(fail('not_found'), { address: 't1' })]).toEqual([true, true, true])
  expect([await gone(fail('timeout')), await gone(fail('unavailable')), await gone(() => ({ state: 'live' })), await gone(() => null), await gone(fail('not_found'), { status: 'offline' }),
    await gone(fail('not_found'), { address: 'host-b/t1' }), await gone(fail('not_found'), { connected: false })]).toEqual(Array(7).fill(false))
})
it('reads a question or an input field only off a screen it could read', () => {
  const pane: Record<string, unknown> = { id: 'p', prompt: { question: 'Allow A?' } }
  const screen = bindFunction(source, 'alertScreen', { state: { panes: [pane] }, promptAsks })
  const { asks } = promptAsks({ question: 'Allow A?' })
  for (const [interaction, said] of [['native', { input: false, asks }], ['input', { input: true }], ['unknown', { input: false }], ['terminal', { input: false }]] as const) {
    pane.interaction = interaction
    expect(screen('p')).toEqual(said)
  }
})
it('an agent\'s notification stays while its machine is offline, core cannot be read or its wait just ended', async () => {
  const over = async (status: string, { ok = true, left = false } = {}) => {
    const state = { ok, panes: [{ id: 'p', coreAddress: 'm/t1', machine: 'k' }], machines: [{ key: 'k', status }] }
    const agent = bindFunction(source, 'alertAgent', { state, reachable: bindFunction(source, 'reachable', { state }), coreAlerts: { justLeft: () => left }, coreSession: { get: () => ({ status: { state: 'working' } }) } })
    return (await alertsOver([{ tag: paneTag('p'), about: { at: 1, kind: 'needs-you' } }], { agent, screen: () => ({}), askedSince: () => false, decisions: async () => null, readAt: () => 0, gone: async () => false, task: async () => null, taskRead: () => false }))[0]
  }
  expect(await over('online')).toBe(true)
  expect([await over('offline'), await over('connecting'), await over('online', { ok: false }), await over('online', { left: true })]).toEqual([false, false, false, false])
})
it('a finish names its terminal only when it is your own agent: wherdr stops a task\'s agent or a coordinator itself', async () => {
  for (const [opts, terminal] of [[{}, 'm/t1'], [{ coordinator: { target: 'coordinator:CO', name: 'Pilot' } }, undefined]] as const) {
    const d = coreDelivery(opts)
    await d.notify('m/t1', 'finished')
    expect((d.pushSend.mock.calls as unknown as [{ about: { terminal?: string } }][])[0]![0].about.terminal).toBe(terminal)
  }
})
it('a held finish is not sent once it was read meanwhile, here or on another device', async () => {
  for (const [meanwhile, sent] of [[{}, 1], [{ readAt: 1 }, 1], [{ readAt: Infinity }, 0], [{ labels: { 'herdr.seen': '4' } }, 0], [{ labels: { 'herdr.seen': '3' } }, 1], [{ viewed: true }, 0]] as const) {
    const opts = { turn: 4, core: 'idle', finish: { event: 'task-finished', task: 'CO-1' } as Finish }
    const held = coreDelivery(opts)
    await held.notify('m/t1', 'finished')
    Object.assign(opts, meanwhile)
    await held.holdFinish.mock.calls[0]![1]()
    expect(held.pushSend).toHaveBeenCalledTimes(sent)
  }
})
it('a test terminal never notifies', async () => {
  for (const kind of ['needs-you', 'finished'] as const) {
    const d = coreDelivery({ test: true })
    await d.notify('m/t1', kind)
    expect(d.pushSend).not.toHaveBeenCalled()
  }
})
it('knows a test terminal: labelled, or started in a task\'s worktree by neither wherdr, herdr nor the task', async () => {
  const run = { machine: 'k', worktree: '/home/user/wt/CO-1' }
  let enabled = true
  const isTest = bindFunction(source, 'isTestTerminal', { REQUEST_LABEL, TEST_LABEL, SPACE_LABEL, TAB_LABEL, WHERDR_TAB_LABEL, LABEL, pmStore: () => ({ enabled: async () => enabled, runs: async () => [run] }) })
  const at = (cwd: string, labels?: Record<string, string>, machine = 'k') => isTest({ cwd, labels }, machine)
  expect(await at('/home/user', { [TEST_LABEL]: '1' })).toBe(true)
  expect(await at(run.worktree)).toBe(true)
  expect(await at(`${run.worktree}/app`)).toBe(true)
  expect([await at(`${run.worktree}-other`), await at('/home/user'), await at(run.worktree, {}, '')]).toEqual([false, false, false])
  for (const label of [REQUEST_LABEL, SPACE_LABEL, TAB_LABEL, WHERDR_TAB_LABEL, LABEL.task, 'wherdr.coordinator']) expect(await at(run.worktree, { [label]: 'x' })).toBe(false)
  enabled = false
  expect(await at(run.worktree)).toBe(false)
})
it('a conversation counts as read only while its machine answers', () => {
  const state = { ok: true, panes: [{ id: 'p', machine: 'k' }], machines: [{ key: 'k', status: 'online' }] }, readAt = new Map<string, number>()
  const noteRead = bindFunction(source, 'noteRead', { readAt, findPane: (id: string) => state.panes.find(p => p.id === id), reachable: bindFunction(source, 'reachable', { state }) })
  noteRead('p', 5)
  noteRead('gone', 5)
  state.machines[0]!.status = 'offline'
  noteRead('p', 9)
  expect([...readAt]).toEqual([['p', 5]])
})
it('names a coordinator by its name, not its agent', async () => {
  const d = coreDelivery({ coordinator: { target: 'coordinator:CO', name: 'Pilot' } })
  await d.notify('m/t1', 'needs-you')
  expect(d.pushSend).toHaveBeenCalledWith(expect.objectContaining({ title: 'laptop · Pilot blocked' }))
})
it('pushes nothing for a viewed agent, a muted one or an unknown terminal', async () => {
  for (const [opts, address] of [[{ viewed: true }, 'm/t1'], [{ allowed: false }, 'm/t1'], [{}, 'm/other']] as const) {
    const d = coreDelivery(opts)
    await d.notify(address, 'finished')
    expect(d.pushSend).not.toHaveBeenCalled()
  }
})
it('leaves a project task\'s agent waiting for you to the grouped push of what waits for you', async () => {
  const d = coreDelivery({ taskAgent: true })
  await d.notify('m/t1', 'needs-you')
  expect(d.pushSend).not.toHaveBeenCalled()
})
it('a task agent\'s finish waits for its task; a coordinator\'s question is pushed as one, a repeated one not at all', async () => {
  const worker = coreDelivery({ finish: { event: 'task-finished', task: 'CO-1' } })
  await worker.notify('m/t1', 'finished', 7)
  expect(worker.pushSend).not.toHaveBeenCalled()
  expect(worker.holdFinish).toHaveBeenCalledWith('CO-1', expect.any(Function), undefined, 7)
  for (const [types, title] of [[['ask'], 'laptop · Claude blocked'], [['finished'], 'laptop · Claude done'], [['stuck'], null]] as const) {
    const d = coreDelivery({ finish: { event: 'ask', or: 'finished', asks: ['"A"'] }, types: [...types] })
    await d.notify('m/t1', 'finished')
    expect(d.asksNotTold).toHaveBeenCalledTimes(types[0] === 'ask' ? 0 : 1)
    if (title) expect(d.pushSend).toHaveBeenCalledWith(expect.objectContaining({ title }))
    else expect(d.pushSend).not.toHaveBeenCalled()
  }
  // The switches and exceptions of when it is sent decide.
  for (const [before, types] of [[['task-finished'], ['task-finished']], [['task-finished'], []], [[], ['task-finished']]] as NotificationEvent[][][]) {
    const opts = { core: 'idle', finish: { event: 'task-finished', task: 'CO-1' } as Finish, types: before }
    const held = coreDelivery(opts)
    await held.notify('m/t1', 'finished')
    opts.types = types!
    await held.holdFinish.mock.calls[0]![1]()
    expect(held.pushSend).toHaveBeenCalledTimes(types!.length)
  }
  const again = coreDelivery({ finish: null })
  await again.notify('m/t1', 'finished')
  expect(again.pushSend).not.toHaveBeenCalled()
})
