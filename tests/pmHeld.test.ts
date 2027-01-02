// Machine holds use the live connection state, not just yesterday's hold text.
import fs from 'node:fs/promises'
import path from 'node:path'
import { afterAll, expect, it, vi } from 'vitest'

const dir = vi.hoisted(() => {
  const d = `${process.env.TMPDIR || '/tmp'}/pm-held-${process.pid}`
  process.env.DATA_DIR = d
  return d
})
import { createPmStore } from '../server/utils/pmStore'
import { coordinatorsView } from '../server/utils/pmCoordinator'
import { company } from '../shared/pm/examples'
import { planSteps } from '../shared/pm/steps'
import { handleCounts, liveCounts } from '../shared/pm/coordinator'
import { coordinatorShown, memberShown } from '../shared/pm/coordinatorActivity'
import { MACHINE_OFFLINE } from '../shared/pm/release'
import { placeTask, type Candidate } from '../shared/pm/placement'
import { DEFAULT_MEMORY } from '../shared/pm/memory'
import type { Run, Task } from '../shared/pm/run'

afterAll(() => fs.rm(dir, { recursive: true, force: true }))
const plan = planSteps(company, { type: 'feature' })
const step = (id: string) => ({ at: plan.findIndex(s => s.id === id), started: true, since: Date.now(), proofs: {}, rounds: {} })
async function setup(name: string, workspace = false, machine = 'remote') {
  const store = createPmStore(path.join(dir, name))
  await store.setEnabled(true)
  await store.saveTemplate(company)
  const project = { key: 'CO', name: 'Company', machine, machines: ['remote'], path: '/src/co', template: 'company', addedAt: 1 }
  await fs.writeFile(store.files.projects, JSON.stringify({ v: 1, projects: workspace ? [
    { ...project, key: 'WS', name: 'Space', kind: 'workspace' }, { ...project, workspace: 'WS' },
  ] : [project] }))
  const add = async (changes: Partial<Task>) => {
    const task = await store.addTask({ project: 'CO', title: 'Example', type: 'feature' })
    return store.saveTask({ ...task, ...changes })
  }
  const row = async (status: 'online' | 'offline' = 'offline') => (await coordinatorsView(store, [
    { key: 'remote', label: 'Laptop', local: false, status }, { key: '', label: 'Home', local: true, status: 'online' },
  ])).find(c => c.project === (workspace ? 'WS' : 'CO'))!
  return { store, add, row }
}

it('counts scheduled, wake and unreachable starts until reconnection, not room waits or online targets', async () => {
  const { add, row } = await setup('starts')
  const remote: Candidate = { key: 'remote', label: 'Laptop', online: false, capacity: null, settings: DEFAULT_MEMORY, running: [] }
  const hold = (prefer?: string) => {
    const result = placeTask({ weight: 'standard', home: remote.key, candidates: [remote], prefer })
    if ('machine' in result) throw new Error('Expected a hold')
    return result.hold
  }
  await add({ origin: 'automation', held: hold() })
  await add({ autopilot: true, held: hold('remote') })
  await add({ machineWait: 'remote', held: 'Waits for Laptop (unreachable)' })
  await add({ machine: '', held: hold('remote') })
  await add({ machineWait: '', held: 'Waits for Home (unreachable)' })
  await add({ held: 'Waits for room: no memory' })
  expect((await row()).work).toEqual({ working: 0, waiting: [], held: 3 })
  expect((await row('online')).work).toBeUndefined()
})

it('uses the explicit wake target away from home, without overriding a legacy run or pinned target', async () => {
  const { add, row } = await setup('wake', false, '')
  const wake = { autopilot: true, held: 'Waits for Laptop (offline)' }
  await add(wake)
  await add({ ...wake, run: 'previous' })
  await add({ ...wake, machine: '' })
  expect((await row()).work).toEqual({ working: 0, waiting: [], held: 1 })
})

it('keeps offline recovery and handed work separate from work and human decisions across workspace counts', async () => {
  const { add, row } = await setup('workspace', true)
  const recovery = { incident: 'incident', cause: 'offline', machine: 'remote', label: 'Laptop', at: 1, n: 1, waits: true } as const
  await add({ state: 'waiting', recovery })
  await add({ state: 'working', step: { ...step('merge'), agent: { kind: 'ci', at: 1, waits: MACHINE_OFFLINE } } })
  await add({ state: 'working', machine: '' })
  const waiting = await add({ state: 'waiting', waiting: 'Choose', waitKind: 'question', recovery })
  await add({ state: 'waiting', recovery, parked: { on: 'CO-1', need: 'input', before: [], at: 1 } })
  const ws = (await row()).workspace!
  const counts = { working: 1, waiting: [waiting.id], held: 2 }
  expect(ws).toMatchObject({ ...counts, members: [{ key: 'CO', ...counts }] })
  const live = handleCounts(ws, ['CO'], [{ id: waiting.id, project: 'CO', needsPerson: true }])
  expect(liveCounts(live, () => true)).toEqual(counts)
  expect(liveCounts(handleCounts(ws, ['CO'], []), () => false)).toEqual({ ...counts, waiting: [] })
})

it('only holds the current step’s active agent, not ended runs or workers retained for review or merge', async () => {
  const { store, add, row } = await setup('runs')
  const start = async (id: string, ...runs: [Run['role'], string, Run['state']?][]) => {
    const t = await add({ state: 'working', step: step(id) })
    for (const [i, [role, machine, state = 'running']] of runs.entries()) {
      await store.saveRun({ id: `${t.id}-${i}`, task: t.id, role, program: 'claude', model: 'sonnet', machine,
        worktree: '/wt', branch: 'work', instructions: '/instructions', terminal: `${machine}/t${i}`, attempt: 1, state, startedAt: i + 1 })
    }
  }
  await start('work', ['worker', 'remote'])
  await start('work', ['worker', 'remote', 'ended'], ['worker', ''])
  await start('review', ['worker', 'remote'], ['reviewer', ''])
  await start('review', ['worker', ''], ['reviewer', 'remote'])
  await start('merge', ['worker', 'remote'])
  const waiting = await add({ state: 'working', step: { ...step('work'), yourTurn: { reason: 'timeout', badge: 'Check work' },
    agent: { kind: 'ci', at: 1, waits: MACHINE_OFFLINE } } })
  expect((await row()).work).toEqual({ working: 3, waiting: [waiting.id], held: 2 })
  expect((await row('online')).work).toEqual({ working: 5, waiting: [waiting.id] })
})

it('keeps held-only coordinators and workspace members under Working', () => {
  expect(coordinatorShown('working', { running: false, held: 1 })).toBe(true)
  expect(memberShown('working', { key: 'CO', working: 0, waiting: [], held: 1 }, { running: false, atWork: new Set() })).toBe(true)
})
