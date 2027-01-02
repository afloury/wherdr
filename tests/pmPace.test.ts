// The pace of a project whose worker is omp: no quota reading, no account, no pacing; only the task-count limits hold.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPmStore, type PmStore } from '../server/utils/pmStore'
import { projectPace } from '../server/utils/pmPace'
import { startChained, startHeld } from '../server/utils/pmMechanic'
import { holdPartsOf, savePlacementHold } from '../server/utils/pmPlace'
import { paceLine } from '../shared/pm/pace'
import { defaultWorkflow } from '../shared/pm/workflow'
import type { Quotas } from '../shared/types'

// Claude has a reading; omp has none.
const quotas = vi.hoisted(() => ({
  value: {
    claude: { at: 1_000, five: { used: 100, resetsAt: 1_000 + 3_600_000, minutes: 300 }, week: { used: 100, resetsAt: 1_000 + 86_400_000, minutes: 10080 } },
    codex: null,
    accounts: [{ key: 'claude:main', program: 'claude', machines: [''] }],
  } as unknown as Quotas,
}))
vi.mock('../server/utils/quotas', async orig => ({ ...(await orig<object>()), readQuotas: async () => quotas.value }))
vi.mock('../server/utils/pacingLog', async orig => ({ ...(await orig<object>()), accountUsedToday: async () => 12 }))
vi.mock('../server/utils/pacingPolicies', async orig => ({ ...(await orig<object>()), readPolicies: async () => ({}) }))

let dir = '', store: PmStore
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-pace-'))
  store = createPmStore(dir)
  await store.setEnabled(true)
  await fs.writeFile(store.files.projects, JSON.stringify({ v: 1, projects: [{ key: 'WEB', name: 'Web', machine: '', path: '/src/web', addedAt: 1 }] }))
})
afterEach(() => fs.rm(dir, { recursive: true, force: true }))

it('keeps only the reset instants of paced machines in placement order', () => {
  const waits = { a: 'paced: quota until 10:00', b: 'paced: quota until 11:00', c: 'paced: until the next reading' }
  const waitParts = { a: ['paced: quota until ', 1000], b: ['paced: quota until ', 2000], c: [waits.c] }
  expect(holdPartsOf(`host-a: ${waits.a}`, waits, waitParts)).toEqual(['host-a: ', 'paced: quota until ', 1000])
  expect(holdPartsOf(`host-b: ${waits.b}; host-a: ${waits.a}; host-c: offline`, waits, waitParts))
    .toEqual(['host-b: ', 'paced: quota until ', 2000, '; host-a: ', 'paced: quota until ', 1000, '; host-c: offline'])
  expect(holdPartsOf('host-a: offline', waits, waitParts)).toBeUndefined()
  expect(holdPartsOf(`host-c: ${waits.c}`, waits, waitParts)).toBeUndefined()
})

it('refreshes a placement hold without repeating it in history until the reason changes', async () => {
  const task = await store.addTask({ project: 'WEB', title: 'Fix', type: 'simple' })
  const prefix = 'host-a: paced: quota until ', suffix = '; host-b: offline'
  const initial = `${prefix}10:00 UTC${suffix}`, local = `${prefix}11:00 AM${suffix}`
  const first = (await savePlacementHold(store, task, initial, [prefix, 36_000_000, suffix]))!
  const zoned = (await savePlacementHold(store, first, local, first.heldParts))!
  const shifted = (await savePlacementHold(store, zoned, local, [prefix, 36_005_000, suffix]))!
  const saved = (await store.task(task.id))!
  expect(saved.held).toBe(local)
  expect(saved.heldParts).toEqual([prefix, 36_005_000, suffix])
  expect(saved.log?.map(entry => entry.text)).toEqual([initial])

  const changed = `${prefix}11:00 AM; host-b: full`
  await savePlacementHold(store, shifted, changed, [prefix, 36_005_000, '; host-b: full'], `resumes once there is room: ${changed}`)
  expect((await store.task(task.id))!.log?.map(entry => entry.text)).toEqual([initial, `resumes once there is room: ${changed}`])
})

it('keeps concurrent edits and logs a placement reason once when two passes saw the same task', async () => {
  const task = await store.addTask({ project: 'WEB', title: 'Fix', type: 'simple' })
  await store.logTask({ ...task, title: 'Edited' }, 'user', 'Updated the brief')
  await Promise.all([savePlacementHold(store, task, 'Offline', undefined), savePlacementHold(store, task, 'Offline', undefined)])
  const saved = (await store.task(task.id))!
  expect(saved).toMatchObject({ title: 'Edited', held: 'Offline' })
  expect(saved.log?.map(entry => entry.text)).toEqual(['Updated the brief', 'Offline'])
})

it('drops a late placement reading after the reset changed or the task started', async () => {
  const held = 'Waits until 10:00'
  const task = await store.addTask({ project: 'WEB', title: 'Fix', type: 'simple' }, { held, heldParts: ['Waits until ', 1000] })
  const refreshed = (await savePlacementHold(store, task, held, ['Waits until ', 2000]))!
  await savePlacementHold(store, task, 'Offline', undefined)
  expect(await store.task(task.id)).toEqual(refreshed)
  const started = await store.saveTask({ ...refreshed, state: 'working', run: 'worker', held: undefined, heldParts: undefined })
  await savePlacementHold(store, refreshed, 'Offline', undefined)
  expect(await store.task(task.id)).toEqual(started)
})

it('does not restore a chain wait or drop a newer hold from a stale engine pass', async () => {
  const before = await store.addTask({ project: 'WEB', title: 'First', type: 'simple' }, { state: 'waiting', waiting: 'Stopped' })
  const next = await store.addTask({ project: 'WEB', title: 'Next', type: 'simple', after: before.id })
  const held = await store.addTask({ project: 'WEB', title: 'Held', type: 'simple' }, { autopilot: true, held: 'Offline' })
  const started = await store.saveTask({ ...next, state: 'working', run: 'worker' })
  const newer = await store.saveTask({ ...held, held: 'Waiting for room' })
  const deps = { store } as Parameters<typeof startChained>[0]
  vi.spyOn(store, 'tasks').mockResolvedValueOnce([before, next])
  await startChained(deps)
  vi.mocked(store.tasks).mockResolvedValueOnce([held])
  await startHeld(deps)
  expect(await store.task(next.id)).toEqual(started)
  expect(await store.task(held.id)).toEqual(newer)
})

describe('projectPace', () => {
  it('a worker on omp: no account, quota unknown, the task-count limits only', async () => {
    await store.saveWorkflow('WEB', { ...defaultWorkflow('WEB'), prefs: { agent: 'omp', model: 'anthropic/claude-sonnet-5-5' } })
    const pace = await projectPace(store, 'WEB', undefined, 2_000, true)
    expect(pace).toMatchObject({ program: 'omp', account: null, quota: null, today: null })
    expect(pace!.verdict.go).toBe(true)
    expect(paceLine(pace!, 2_000)).toBe('omp · no quota reading for OMP · task-count limits only')
  })
  it('a worker on Claude is still read from its account', async () => {
    await store.saveWorkflow('WEB', { ...defaultWorkflow('WEB'), prefs: { agent: 'claude', model: 'sonnet' } })
    const pace = await projectPace(store, 'WEB', undefined, 2_000)
    expect(pace).toMatchObject({ program: 'claude', account: { key: 'claude:main' }, quota: { at: 1_000 } })
  })
})
