import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { bindFunction } from './stateFunction'
import type { NotificationEvent } from '../shared/notificationRules'
import { paneTag } from '../shared/alertAbout'
import { alertsOver } from '../server/utils/alertsOver'
import { REQUEST_LABEL, seenTurn, TEST_LABEL } from '../shared/coreInventory'
import { SPACE_LABEL, TAB_LABEL, WHERDR_TAB_LABEL } from '../shared/coreLayout'
import { LABEL } from '../shared/pm/run'
import type { Finish } from '../server/utils/pmFinish'

const source = readFileSync('server/utils/state.ts', 'utf8')
function coreDelivery(opts: { viewed?: boolean, allowed?: boolean, taskAgent?: boolean, coordinator?: { target: string, name: string }, finish?: Finish | null, types?: NotificationEvent[], turn?: number, core?: string, labels?: Record<string, string>, readAt?: number, test?: boolean } = {}) {
  const pane = { id: 'w1:p1', coreAddress: 'm/t1', machine: 'k', workspace: 'w1', agent: 'claude', status: 'blocked', title: 'Example' }
  const pushSend = vi.fn(async () => 1), holdFinish = vi.fn(), asksNotTold = vi.fn(async () => {})
  const notify = bindFunction(source, 'notifyCorePane', {
    notificationAllowed: async (e: NotificationEvent) => opts.types?.includes(e) ?? opts.allowed ?? true, isViewed: () => opts.viewed ?? false, notificationTitle: (s: string) => s,
    state: { workspaces: [{ id: 'w1', label: 'demo' }], panes: [pane], machines: [{ key: 'k', label: 'laptop' }, { key: '', label: 'Local' }] },
    isTaskAgent: async () => opts.taskAgent ?? false, coordinatorAt: async () => opts.coordinator,
    agentLabel: () => 'Claude', agentNotificationTitle: (kind: string, who: string) => ({ title: `${who} ${kind}`, titleFr: '' }), pushSend, log: () => {},
    finishOf: async () => opts.finish === undefined ? { event: 'finished' } : opts.finish, holdFinish, asksNotTold, pmStore: () => ({}), paneTag, seenTurn, lastRead: () => opts.readAt ?? 0, isTestTerminal: async () => opts.test ?? false,
    coreSession: { get: () => ({ turn: opts.turn, labels: opts.labels, status: { state: opts.core ?? 'blocked' } }) }, lastSaid: async () => '',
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
    const d = coreDelivery({ core })
    await d.notify('m/t1', 'needs-you')
    expect(d.pushSend).toHaveBeenLastCalledWith(expect.objectContaining({ about: { at: expect.any(Number), kind, terminal: 'm/t1' } }))
  }
  const opts = { turn: 4, finish: { event: 'task-finished', task: 'CO-1' } as Finish }
  const held = coreDelivery(opts)
  await held.notify('m/t1', 'finished')
  opts.turn = 5
  await held.holdFinish.mock.calls[0]![1]()
  expect(held.pushSend).toHaveBeenCalledWith(expect.objectContaining({ about: { at: expect.any(Number), kind: 'finished', turn: 4 } }))
})
it('an agent\'s notification stays while its machine is offline, core cannot be read or its wait just ended', async () => {
  const over = async (status: string, { ok = true, left = false } = {}) => {
    const state = { ok, panes: [{ id: 'p', coreAddress: 'm/t1', machine: 'k' }], machines: [{ key: 'k', status }] }
    const agent = bindFunction(source, 'alertAgent', { state, reachable: bindFunction(source, 'reachable', { state }), coreAlerts: { justLeft: () => left }, coreSession: { get: () => ({ status: { state: 'working' } }) } })
    return (await alertsOver([{ tag: paneTag('p'), about: { at: 1, kind: 'needs-you' } }], { agent, decisions: async () => null, readAt: () => 0, inventory: async () => null, task: async () => null }))[0]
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
    const opts = { turn: 4, finish: { event: 'task-finished', task: 'CO-1' } as Finish }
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
    const opts = { finish: { event: 'task-finished', task: 'CO-1' } as Finish, types: before }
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
