import { setImmediate as settled } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { createCoreSubagents } from '../server/utils/coreSubagents'
import { BACKGROUND_EXECS, inBackgroundSlot } from '../server/utils/coreSlots'
import type { HerdrState, Subagent } from '../shared/types'

const child: Subagent = { id: 'c1', name: 'child', startedAt: 1, running: true }
type Read = NonNullable<Parameters<typeof createCoreSubagents>[0]['read']>
type Reply = Awaited<ReturnType<Read>>

function setup() {
  let time = 100_000
  const calls: { inputs: Parameters<Read>[1], answer: (reply: Reply) => Promise<void> }[] = []
  const pids = new Map([['t1', 11], ['t2', 22]])
  const subagents = createCoreSubagents({
    terminal: address => ({ address, cwd: '/home/user', state: 'running', pid: pids.get(address) }),
    call: async () => { throw new Error('unused') },
    wake: () => {},
    now: () => time,
    read: (_on, inputs) => {
      const { promise, resolve } = Promise.withResolvers<Reply>()
      calls.push({ inputs, answer: async (reply) => { resolve(reply); await settled() } })
      return promise
    },
  })
  // A new state each poll, as readCoreState builds it.
  const poll = (addresses = ['t1'], { title = 'work', status = 'online' as 'online' | 'offline', after = 0, enabled = true } = {}) => {
    time += after
    const state = {
      ok: true, machines: [{ key: '', label: 'host-a', local: true, status, error: null }],
      panes: addresses.map(a => ({ id: a, coreAddress: a, machine: '', agent: 'codex', title, cwd: '/home/user', agentSession: null })),
    } as unknown as HerdrState
    subagents.apply(state, enabled)
    return state.panes.map(p => p.subagents)
  }
  return { calls, pids, poll }
}

describe('core subagents', () => {
  it('never probes while disabled and starts fresh when re-enabled', async () => {
    const { calls, poll } = setup()
    poll(['t1'], { enabled: false })
    expect(calls).toHaveLength(0)
    poll()
    await calls[0]!.answer([{ agents: [child] }])
    expect(poll()).toEqual([[child]])
    expect(poll(['t1'], { enabled: false, after: 5000 })).toEqual([undefined])
    expect(calls).toHaveLength(1)
    expect(poll()).toEqual([undefined])
    await calls[1]!.answer([{ agents: [] }])
    expect(poll()).toEqual([[]])
  })

  it('skips a queued read if disabled before the slot opens', async () => {
    const { calls, poll } = setup()
    const gate = Promise.withResolvers<void>()
    const busy = Array.from({ length: BACKGROUND_EXECS }, () => inBackgroundSlot('', 1000, () => gate.promise))
    try {
      poll()
      poll(['t1'], { enabled: false })
    } finally {
      gate.resolve()
      await Promise.all(busy)
    }
    expect(calls).toHaveLength(0)
  })

  it('keeps unknown, ambiguous, none and running apart', async () => {
    for (const [reply, shown] of [[undefined, undefined], [null, null], [{ agents: [] }, []], [{ agents: [child] }, [child]]] as const) {
      const { calls, poll } = setup()
      poll()
      await calls[0]!.answer([reply] as Reply)
      expect(poll()).toEqual([shown])
    }
  })

  it.each([
    ['another title', { title: 'other' }],
    ['an offline machine', { status: 'offline' as const }],
    ['an old reading', { after: 20_000 }],
  ])('drops the reading for %s', async (_, change) => {
    const { calls, poll } = setup()
    poll()
    await calls[0]!.answer([{ agents: [child] }])
    expect(poll(['t1'], change)).toEqual([undefined])
  })

  it('ignores a reply for the program that ran before', async () => {
    const { calls, pids, poll } = setup()
    poll()
    pids.set('t1', 12)
    poll()
    await calls[0]!.answer([{ agents: [child] }])
    expect(poll()).toEqual([undefined])
  })

  it('shows neither of two terminals naming one conversation', async () => {
    const { calls, poll } = setup()
    poll(['t1', 't2'])
    await calls[0]!.answer([{ agents: [child], root: 'r' }, { agents: [child], root: 'r' }])
    expect(poll(['t1', 't2'])).toEqual([null, null])
  })

  it('probes a machine once more after its last session goes', async () => {
    const { calls, poll } = setup()
    poll()
    await calls[0]!.answer([{ agents: [] }])
    poll([], { after: 5000 })
    await calls[1]!.answer([])
    poll([], { after: 5000 })
    expect(calls.map(c => c.inputs.length)).toEqual([1, 0])
  })
})
