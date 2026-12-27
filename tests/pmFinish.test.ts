import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { decisionEvent, type Decision } from '../shared/pm/decisions'
import { noteTurn } from '../server/utils/coordinatorTurn'
import { decisionsTick, resetDecisionsTold } from '../server/utils/pmDecisions'
import { finishOf } from '../server/utils/pmFinish'
import { createPmStore, type PmStore } from '../server/utils/pmStore'

let dir = '', store: PmStore, clock = 1000
beforeEach(async () => {
  vi.spyOn(Date, 'now').mockImplementation(() => ++clock)
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-finish-'))
  store = createPmStore(dir)
  await store.setEnabled(true)
  await fs.writeFile(store.files.projects, JSON.stringify({ v: 1, projects: [{ key: 'GH', name: 'Website', machine: '', path: '/src/gh', template: 'github', addedAt: 1 }] }))
  await store.saveCoordinator({ project: 'GH', tokenHash: '', terminal: 't1' })
})
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(dir, { recursive: true, force: true }) })
it('a coordinator\'s finish is its answer to the user only in a turn the user started (a message or a click on its card)', async () => {
  for (const [kind, event] of [['wake', 'scheduled'], ['user', 'finished'], ['relay', 'scheduled'], ['card', 'finished']] as const) {
    await noteTurn(store, 'GH', kind)
    expect(await finishOf(store, 't1', undefined)).toBe(event)
  }
})
it('tells a task\'s agent, an automation\'s and the user\'s own apart', async () => {
  const task = await store.addTask({ project: 'GH', title: 'Fix it', type: 'simple' })
  const of = (id?: string) => finishOf(store, 't9', id ? { 'wherdr.task': id } : {})
  expect(await of(task.id)).toBe('task-finished')
  await store.saveTask({ ...task, auto: 'nightly' })
  expect(await of(task.id)).toBe('scheduled')
  expect(await of()).toBe('finished')
})
it('gives each waiting decision its type', () => {
  const type = (group: Decision['group'], failed?: true) => decisionEvent({ group, failed })
  expect([type('agent'), type('proposal'), type('arbitrate'), type('step'), type('step', true), type('stopped'), type('overdue'), type('coordinator')])
    .toEqual(['ask', 'ask', 'review', 'review', 'stuck', 'stuck', 'stuck', 'stuck'])
})
it('leaves a decision of a type switched off out of the grouped push', async () => {
  resetDecisionsTold()
  const notify = vi.fn(async () => {})
  const task = await store.addTask({ project: 'GH', title: 'Fix it', type: 'simple' })
  const waits = { ...task, state: 'waiting' as const, waitKind: 'question' as const, waiting: 'Which port?' }
  const tick = async (t: typeof task, ...types: string[]) => { await store.saveTask(t); await decisionsTick(store, notify, async (_, e) => types.includes(e)) }
  await tick(task)
  await tick(waits, 'review')
  expect(notify).not.toHaveBeenCalled()
  await tick(task)
  await tick(waits, 'ask')
  expect(notify).toHaveBeenCalledTimes(1)
})
