// A direct reply from a task's agent conversation: logged on the task once it is typed, shown on its
// card until the agent reports again, and said once in its coordinators' next ordinary wake (pmReply.ts).
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
vi.hoisted(async () => { const { mkdtempSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); process.env.DATA_DIR = mkdtempSync(`${tmpdir()}/wherdr-pm-reply-`) })
import { createPmStore, type PmStore } from '../server/utils/pmStore'
import { hhmm, noticeLines, sendThenLog, userRepliedTo } from '../server/utils/pmReply'
import { coreSend, type CoreInputDeps } from '../server/utils/coreInput'
import { createDelivered, type DeliveredRecord } from '../server/utils/delivered'
import { createHeld } from '../server/utils/coreHeld'
import { wakeTick } from '../server/utils/pmWakes'
import { MAIN } from '../shared/pm/coordinator'
import { cardOf } from '../shared/pm/board'
import { enqueue } from '../shared/pm/wakes'
import { planSteps, type StepState } from '../shared/pm/steps'
import { common, company } from '../shared/pm/examples'
import type { Run } from '../shared/pm/run'
import type { Pane } from '../shared/types'

let dir = '', store: PmStore
const NOW = Date.now()
const state = (at: number): StepState => ({ at, started: true, proofs: {}, rounds: {} })
const run = (task: string, over: Partial<Run> = {}): Run => ({ id: `r-${task}-${over.role ?? 'worker'}`, task, role: 'worker', program: 'claude', model: 'm', machine: '', worktree: '/w', branch: 'b', instructions: 'i', terminal: 'host/t1', attempt: 1, state: 'running', startedAt: 1, ...over })

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-reply-'))
  store = createPmStore(dir)
  await store.setEnabled(true)
  await store.saveTemplate(company)
  await store.saveTemplate(common)
  await fs.writeFile(store.files.projects, JSON.stringify({ v: 1, projects: [{ key: 'CO', name: 'Company', machine: '', path: '/src/co', template: 'company', addedAt: 1 }] }))
  await store.saveCoordinator({ project: 'CO', tokenHash: '', terminal: 'host/co' })
  await store.saveCoordinator({ project: MAIN, tokenHash: '', terminal: 'host/alfred' })
})
afterEach(() => fs.rm(dir, { recursive: true, force: true }))

const working = async () => {
  const task = await store.addTask({ project: 'CO', title: 'Fix', type: 'feature' })
  await store.saveTask({ ...task, state: 'working', step: state(1) })
  await store.saveRun(run(task.id))
  return task.id
}
const userLines = async (id: string) => ((await store.task(id))!.log ?? []).filter(l => l.by === 'user').map(l => l.text)

describe('a message sent from the conversation', () => {
  // coreSend as prompt.post.ts calls it: a delivery memory (retries) and the queue held while installing.
  const send = (installing = false) => {
    let saved: DeliveredRecord[] | null = null
    const delivered = createDelivered({ load: () => saved, save: (l) => { saved = l } })
    const pane = { id: 't1', workspace: 'w1', coreAddress: 'host/t1', agent: 'codex', installing } as Pane
    const d: CoreInputDeps = { call: async () => ({ started: true }) as never, pane: () => pane, panes: () => [pane], refresh: () => {}, turnSettleMs: 0, delivered, held: createHeld(async () => {}) }
    return (text: string, client_id?: string) => sendThenLog(beforeSend => coreSend(d, { pane_id: 't1', text, client_id }, { holdWhileInstalling: true, beforeSend }), async () => {}, () => userRepliedTo(store, 'host/t1', text, NOW))
  }

  it('is logged once delivered, and once for a retry with the same client id', async () => {
    const id = await working()
    const s = send()
    await Promise.all([s('use squash', 'w-a'), s('use squash', 'w-a')])
    expect(await s('use squash', 'w-a')).toMatchObject({ delivered: true })
    expect(await userLines(id)).toEqual(['you replied to the worker: use squash'])
  })

  it('is not logged while held for an installing agent, nor as a slash command', async () => {
    const id = await working()
    expect(await send(true)('use squash', 'w-b')).toMatchObject({ queued: expect.anything() })
    await send()('/compact')
    expect(await userLines(id)).toEqual([])
    expect((await store.task(id))!.replied).toBeUndefined()
  })
})

describe('the run it answers', () => {
  it('is the newest live worker or reviewer run behind the terminal', async () => {
    const id = await working()
    const other = (await store.addTask({ project: 'CO', title: 'Other', type: 'feature' })).id
    await store.saveRun(run(other, { id: 'r-new', role: 'reviewer', startedAt: 5 }))
    expect(await userRepliedTo(store, 'host/t1', `  go\n  on ${'x'.repeat(200)}`, NOW)).toBe(true)
    expect(await userLines(id)).toEqual([])
    expect((await userLines(other))[0]).toMatch(/^you replied to the reviewer: go on x+…$/)
  })

  it('ignores an ended run and a coordinator\'s terminal', async () => {
    const id = await working()
    await store.saveRun(run(id, { state: 'ended' }))
    expect(await userRepliedTo(store, 'host/t1', 'hi', NOW)).toBe(false)
    expect(await userRepliedTo(store, 'host/co', 'hi', NOW)).toBe(false)
    expect(await userLines(id)).toEqual([])
  })
})

it('shows on the card until the agent reports again', async () => {
  const id = await working()
  await userRepliedTo(store, 'host/t1', 'go on', NOW)
  const plan = planSteps(company, { type: 'feature' }), task = (await store.task(id))!
  expect(cardOf(task, plan, [], NOW).replied).toEqual({ at: NOW, role: 'worker', said: 'go on' })
  expect(cardOf({ ...task, workReports: [{ step: 'work', text: 'done' }] }, plan, [], NOW).replied).toBeUndefined()
})

it('creates no wake; the next ordinary wake of the coordinator and of Alfred says it once', async () => {
  const id = await working()
  await userRepliedTo(store, 'host/t1', 'take the second option', NOW)
  expect(await store.wakes(NOW)).toEqual([])
  const sent: string[] = []
  const call = async (method: string, params: Record<string, string>) => {
    if (method === 'terminal.get') return { status: 'idle' }
    if (method === 'terminal.send') sent.push(params.text!)
    return {}
  }
  const tick = (now: number) => wakeTick({ store, call, machines: () => [] } as unknown as Parameters<typeof wakeTick>[0], now)
  const notice = `User replied directly to ${id}'s worker at ${hhmm(NOW)}: take the second option`
  for (const [i, key] of ['CO', MAIN, 'CO'].entries()) {
    await store.saveWakes([enqueue([], key, ['hello'], NOW + 100_000 * (i + 1), `w${i}`, true)])
    expect(await tick(NOW + 100_000 * (i + 1) + 1000)).toEqual([key])
  }
  expect(sent.map(s => s.includes(notice))).toEqual([true, true, false])
  expect(noticeLines(Array.from({ length: 12 }, (_, i) => ({ task: 'CO-1', shown: 'CO-1', at: i + 1, role: 'worker' as const, said: 'x' }))).at(-1)).toContain('and 2 more')
})
