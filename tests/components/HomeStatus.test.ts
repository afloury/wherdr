// pm show --status and Home read the same invented project and live panes.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import HomeView from '~/components/HomeView.vue'
import { eventsOpen, herdrState, showWaiting } from '~/composables/useHerdr'
import { homeListReady } from '~/composables/useHomeLoad'
import { taskAgents } from '~/composables/useTaskAgents'
import type { Pane } from '#shared/types'
import { github } from '#shared/pm/examples'
import type { Task } from '#shared/pm/run'
import { coordinatorHomeStatus, taskHomeStatus } from '../../server/utils/pmHomeStatus'
import { boardAgents } from '../../server/utils/pmBoard'
import { createPmStore, type PmStore } from '../../server/utils/pmStore'

const since = 1000
const machines = [{ key: '', label: 'Server', local: true, status: 'online' as const, error: null }]
const pane = (n: number, status: Pane['status']): Pane => ({
  id: `w${n}:p1`, coreAddress: `t${n}`, workspace: `w${n}`, tab: `w${n}:t1`, tabLabel: null, agent: 'claude', name: null, label: null,
  status, title: null, cwd: null, agentSession: null, since, preview: `Private line ${n}`,
})
const panes = [pane(1, 'idle'), pane(2, 'working'), pane(3, 'idle'), pane(5, 'idle'), pane(9, 'working')]
const workspaces = panes.map((p, i) => ({ id: p.workspace, number: i + 1, label: p.workspace, status: null, worktree: false }))
const task = (n: number, more: Partial<Task> = {}): Task => ({
  id: `CO-${n}`, project: 'CO', title: `Task ${n}`, description: '', type: 'simple', state: 'working', run: `r${n}`, createdAt: 1,
  step: { at: n === 3 ? 4 : 1, started: true, since, told: since, rounds: {}, proofs: {} }, ...more,
})
const tasks = [
  task(1, { state: 'waiting', waitKind: 'question', waiting: 'Which one?' }), task(2),
  task(3, { mergeAfter: 'CO-4', queue: 1, queueOut: 'waits for CO-4 to be done' }),
  task(4, { run: undefined }), task(5),
]
let dir: string, store: PmStore
const deps = () => ({ store, machines: () => machines, panes: () => panes, workspaces: () => workspaces })
beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-home-status-'))
  store = createPmStore(dir)
  await store.setEnabled(true)
  await store.saveTemplate(github)
  await fs.writeFile(store.files.projects, JSON.stringify({ v: 1, projects: [{ key: 'CO', name: 'Company', machine: '', path: '/src/co', template: 'github', addedAt: 1 }] }))
  await store.saveCoordinator({ project: 'CO', tokenHash: '', terminal: 't9' })
  for (const t of tasks) await store.saveTask(t)
  for (const n of [1, 2, 3, 5]) await store.saveRun({
    id: `r${n}`, task: `CO-${n}`, role: 'worker', program: 'claude', model: 'test', machine: '', worktree: '/work', branch: 'test',
    instructions: '/instructions', terminal: `t${n}`, state: 'running', startedAt: since, attempt: 1,
  })
})
afterAll(() => fs.rm(dir, { recursive: true, force: true }))
afterEach(() => {
  showWaiting.value = homeListReady.value = eventsOpen.value = false
  taskAgents.value = {}
  herdrState.value = { ok: false, workspaces: [], panes: [] }
})
registerEndpoint('/api/pm/agents', () => boardAgents(store))
registerEndpoint('/api/pm/coordinators', () => [])
registerEndpoint('/api/quotas', () => ({}))

it('reports semantic waits with the display off, and agrees with the enabled Home list', async () => {
  showWaiting.value = false
  expect(await taskHomeStatus(deps(), task(3))).toEqual({ group: 'Waiting', reason: 'Waiting for CO-4', since })
  showWaiting.value = true
  taskAgents.value = await boardAgents(store)
  herdrState.value = { ok: true, panes: structuredClone(panes), workspaces, machines }
  homeListReady.value = eventsOpen.value = true
  const pass = { template: '<div><slot /></div>' }
  const view = await mountSuspended(HomeView, { global: { stubs: { UContextMenu: pass, UTooltip: pass, AlfredRow: true, ReviewCard: true, CoordinatorsSection: true } } })
  try {
    const expected = [
      [1, 'blocked', 'Your turn', 'User action needed'], [2, 'working', 'Working', 'Agent active'],
      [3, 'waiting', 'Waiting', 'Waiting for CO-4'], [5, 'ready', 'Ready', 'Agent idle'],
    ] as const
    for (const [n, key, group, reason] of expected) {
      const said = await taskHomeStatus(deps(), task(n))
      expect(said).toEqual({ group, reason, since: n === 1 ? null : since })
      const card = view.find(`.state-group.${key} [data-pane="w${n}:p1"]`)
      expect(card.exists(), `CO-${n} under ${group}`).toBe(true)
      if (key === 'waiting') expect(card.text()).toContain(said.reason)
    }
    expect(await taskHomeStatus(deps(), task(4))).toEqual({ group: null, reason: 'No card on Home', since: null })
  } finally { view.unmount() }
})

it('dates Your turn from an approval request, not the unchanged idle pane', async () => {
  const approval = task(5, { needsHuman: { kind: 'approval', at: 5000, pushed: 0, step: 1 } })
  await store.saveTask(approval)
  try {
    expect(await taskHomeStatus(deps(), approval)).toEqual({ group: 'Your turn', reason: 'User action needed', since: 5000 })
    for (const status of ['blocked', 'working'] as const) {
      const live = { ...deps(), panes: () => [pane(5, status)] }
      expect(await taskHomeStatus(live, approval)).toMatchObject({ group: status === 'working' ? 'Working' : 'Your turn', since })
    }
  } finally { await store.saveTask(task(5)) }
})

it('reports a coordinator proposal without returning its contents or pane preview', async () => {
  expect(await coordinatorHomeStatus(deps(), 'CO')).toEqual({ group: 'Working', reason: 'Agent active', since })
  await store.updateCoordinator('CO', c => ({ ...c, proposal: { template: github, diff: 'Private changes', base: 1, at: 6000 } }))
  expect(await coordinatorHomeStatus(deps(), 'CO')).toEqual({ group: 'Your turn', reason: 'A workflow change waits for you', since: 6000 })
})
