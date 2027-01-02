import { readFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { bindFunction } from './stateFunction'
import type { NotificationEvent } from '../shared/notificationRules'
import { paneTag } from '../shared/alertAbout'
import { alertsOver } from '../server/utils/alertsOver'
import type { Finish } from '../server/utils/pmFinish'

const source = readFileSync('server/utils/state.ts', 'utf8')
function coreDelivery(opts: { viewed?: boolean, allowed?: boolean, taskAgent?: boolean, coordinator?: { target: string, name: string }, finish?: Finish | null, types?: NotificationEvent[], turn?: number, core?: string } = {}) {
  const pane = { id: 'w1:p1', coreAddress: 'm/t1', machine: 'k', workspace: 'w1', agent: 'claude', status: 'blocked', title: 'Example' }
  const pushSend = vi.fn(async () => 1), holdFinish = vi.fn(), asksNotTold = vi.fn(async () => {})
  const notify = bindFunction(source, 'notifyCorePane', {
    notificationAllowed: async (e: NotificationEvent) => opts.types?.includes(e) ?? opts.allowed ?? true, isViewed: () => opts.viewed ?? false, notificationTitle: (s: string) => s,
    state: { workspaces: [{ id: 'w1', label: 'demo' }], panes: [pane], machines: [{ key: 'k', label: 'laptop' }, { key: '', label: 'Local' }] },
    isTaskAgent: async () => opts.taskAgent ?? false, coordinatorAt: async () => opts.coordinator,
    agentLabel: () => 'Claude', agentNotificationTitle: (kind: string, who: string) => ({ title: `${who} ${kind}`, titleFr: '' }), pushSend, log: () => {},
    finishOf: async () => opts.finish === undefined ? { event: 'finished' } : opts.finish, holdFinish, asksNotTold, pmStore: () => ({}), paneTag, coreSession: { get: () => ({ turn: opts.turn, status: { state: opts.core ?? 'blocked' } }) }, lastSaid: async () => '',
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
    expect(d.pushSend).toHaveBeenLastCalledWith(expect.objectContaining({ about: { at: expect.any(Number), kind } }))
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
    return (await alertsOver([{ tag: paneTag('p'), about: { at: 1, kind: 'needs-you' } }], { agent, decisions: async () => null }))[0]
  }
  expect(await over('online')).toBe(true)
  expect([await over('offline'), await over('connecting'), await over('online', { ok: false }), await over('online', { left: true })]).toEqual([false, false, false, false])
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
  expect(worker.holdFinish).toHaveBeenCalledWith('CO-1', expect.any(Function), undefined, 7, 'm/t1')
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
