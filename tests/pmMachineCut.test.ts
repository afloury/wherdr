import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CoreError } from '../bin/lib/hc.mjs'
import { createPmStore } from '../server/utils/pmStore'
import { startTask, type PmLaunchDeps } from '../server/utils/pmLaunch'
import { mechanicTick } from '../server/utils/pmMechanic'
import { actionsSettled, countedCards, startAction } from '../server/utils/pmBoard'
import { actionFix } from '../shared/pm/refusal'
import { cardStatus, toHandle } from '../shared/pm/board'
import { CUT_WAIT, RETRY_TRIES, initialState, onEvent, type PlannedStep } from '../shared/pm/steps'
import type { Template } from '../shared/pm/workflow'

const flow: Template = {
  id: 'flow', prefs: { agent: 'claude', model: 'sonnet' },
  taskTypes: { simple: { steps: [{ id: 'todo', column: 'To do' },
    { id: 'work', column: 'Working', holder: 'worker', ends: 'report' },
    { id: 'pr', column: 'Working', holder: 'none', ends: 'action', action: { kind: 'github.pr', base: 'v3' } },
    { id: 'done', column: 'Done' }] } },
}
const lost = () => new CoreError('unavailable', 'lost the line to box during the call', 'it may have happened there; check, then retry')
const LOST = 'lost the line to box during the call (unavailable: it may have happened there; check, then retry)'

describe('a step action cut by its machine', () => {
  let dir = ''
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-cut-')) })
  afterEach(() => fs.rm(dir, { recursive: true, force: true }))

  // WH-1 entering its PR step. pr: what the PR script answers, one per call, then its link; tries: how many ran.
  async function setup(pr: (() => never)[]) {
    const store = createPmStore(dir), machine = { key: 'm1', label: 'box', local: false, status: 'online' }
    const at = { tries: 0, answers: true }
    await store.setEnabled(true)
    await store.saveTemplate(flow)
    await store.addProject({ key: 'WH', machine: 'm1', path: '/src/wh', template: 'flow' }, async (_m, p) => p)
    const out = (text: string) => ({ code: 0, stdout: Buffer.from(text).toString('base64') })
    const call = async (method: string, p: Record<string, unknown>) => {
      if (method === 'terminal.run') return { address: 'box/t1' }
      if (method === 'terminal.list') return { terminals: [] }
      if (method !== 'machine.exec') return { state: 'running' }
      if (!at.answers) throw new CoreError('unreachable', 'no answer from box')
      const script = (p.argv as string[])[2]!
      if (script.includes('gh pr create')) { at.tries++; pr.shift()?.(); return out('https://github.com/o/r/pull/1') }
      return out(script.includes('command -v') ? 'claude' : script.includes('$HOME') ? '/home/u' : '')
    }
    const deps = { call, store, machines: () => [machine], launchWatchMs: 0 } as unknown as PmLaunchDeps
    await store.addTask({ project: 'WH', title: 'Cut', type: 'simple' })
    await startTask(deps, 'WH-1')
    const t = (await store.task('WH-1'))!
    await store.saveTask({ ...t, step: { ...t.step!, at: 2, since: Date.now(), acting: true, tries: { pr: 1 } } })
    const task = async () => (await store.task('WH-1'))!
    return {
      store, machine, at, task,
      run: async () => { startAction(deps, 'WH-1'); await actionsSettled() },
      tick: async () => { await mechanicTick(deps); await actionsSettled() },
      card: async () => (await countedCards(store, [await task()]))[0]!,
    }
  }

  it('waits while the machine is away, out of Tasks to review, then runs again and ends the step', async () => {
    const s = await setup([() => { throw lost() }])
    await s.run()
    expect((await s.task()).step).toMatchObject({ at: 2, cut: { error: LOST }, tries: { pr: 1 } })
    s.machine.status = 'offline'
    await s.tick()
    // Said online again, but it does not answer yet.
    s.machine.status = 'online'
    s.at.answers = false
    await s.tick()
    const card = await s.card()
    expect([s.at.tries, card.yourTurn, toHandle([card]), cardStatus(card)?.text]).toEqual([1, undefined, [], CUT_WAIT])
    expect((await s.task()).step!.tries).toEqual({ pr: 1 })
    s.at.answers = true
    await s.tick()
    expect(s.at.tries).toBe(2)
    expect((await s.task()).step).toMatchObject({ done: true, proofs: { pr: { link: 'https://github.com/o/r/pull/1' } } })
  })

  it('tries nothing and counts nothing when the machine is offline before the action runs', async () => {
    const s = await setup([])
    s.machine.status = 'offline'
    await s.run()
    await s.tick()
    expect([s.at.tries, (await s.task()).step!.tries, (await s.card()).yourTurn]).toEqual([0, { pr: 1 }, undefined])
    s.machine.status = 'online'
    await s.tick()
    expect([s.at.tries, (await s.task()).step!.done]).toEqual([1, true])
  })

  // The machine list still says online, herdr-core refuses the call before it is sent.
  it('counts no try for a call refused before it was sent, even at the last one', async () => {
    const away = () => { throw new CoreError('unavailable', 'box is unreachable: the connection closed', 'hc machine ls shows when it comes back') }
    const s = await setup([() => { throw lost() }, () => { throw lost() }, away, away])
    await s.run()
    for (let i = 0; i < 3; i++) await s.tick()
    expect([s.at.tries, toHandle([await s.card()])]).toEqual([4, []])
    await s.tick()
    expect((await s.task()).step!.done).toBe(true)
  })

  it('takes a task cut before wherdr waited out of Tasks to review while its machine is offline', async () => {
    const s = await setup([])
    const t = await s.task()
    await s.store.saveTask({ ...t, step: { ...t.step!, acting: undefined, yourTurn: { reason: 'action', badge: `pr: ${LOST}`, error: LOST } } })
    expect(toHandle([await s.card()])).toHaveLength(1)
    s.machine.status = 'offline'
    await s.tick()
    const card = await s.card()
    expect([s.at.tries, toHandle([card]), cardStatus(card)?.text]).toEqual([0, [], CUT_WAIT])
    s.machine.status = 'online'
    await s.tick()
    expect([s.at.tries, (await s.task()).step!.done]).toEqual([1, true])
  })

  it('is the user\'s past its tries with the machine there', async () => {
    const s = await setup(Array.from({ length: RETRY_TRIES }, () => () => { throw lost() }))
    await s.run()
    for (let i = 0; i < RETRY_TRIES + 1; i++) await s.tick()
    expect(s.at.tries).toBe(RETRY_TRIES)
    expect((await s.task()).step!.yourTurn).toMatchObject({ reason: 'action', error: LOST })
    expect(toHandle([await s.card()])).toHaveLength(1)
  })
})

it('leaves a guarded landing, a merge or a removed machine to the user', () => {
  const plans: PlannedStep[] = [
    { id: 'land', ends: 'action', action: { kind: 'git.land', target: 'main' }, guarded: true, text: '' },
    { id: 'merge', ends: 'action', action: { kind: 'github.merge' }, text: '' },
  ]
  for (const step of plans) {
    const s = onEvent([step], { ...initialState(), started: true, acting: true, tries: { [step.id]: 1 } }, { kind: 'action-result', ok: false, error: LOST }, 1).state
    expect([s.cut, s.yourTurn?.error]).toEqual([undefined, LOST])
  }
  const gone = 'unknown machine "box" (machine_unknown: see hc machine ls)', push: PlannedStep = { id: 'push', ends: 'action', action: { kind: 'git.push' }, text: '' }
  const s = onEvent([push], { ...initialState(), started: true, acting: true, tries: { push: 1 } }, { kind: 'action-result', ok: false, error: gone }, 1).state
  expect([s.cut, s.yourTurn?.error, actionFix(gone)]).toEqual([undefined, gone, 'outside'])
})
