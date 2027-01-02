// Home's Waiting group (Settings > Appearance > Home screen): off by default.
import { afterEach, expect, it, vi } from 'vitest'
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { nextTick } from 'vue'
import HomeView from '~/components/HomeView.vue'
import { herdrState, homeGroupBy, showWaiting } from '~/composables/useHerdr'
import { homeListReady } from '~/composables/useHomeLoad'
import { taskAgents } from '~/composables/useTaskAgents'
import type { Pane } from '#shared/types'

const since = Date.now() - 12.5 * 60_000
const agent = (task: string, more = {}) => ({ task, shown: task, title: `Title ${task}`, role: 'dev', ...more })
const agents = {
  'host/t1': agent('CO-1', { waiting: { kind: 'ci', since } }),
  'host/t2': agent('CO-1', { role: 'review', reserve: true }), // finished, unread: more urgent than a plain idle agent
  'host/t3': agent('CO-2', { waiting: { kind: 'review', since } }),
  'host/t4': agent('CO-3'),
  'host/t5': agent('CO-4', { waiting: { kind: 'dependency', since, detail: 'CO-2, CO-3' } }),
  'host/t6': agent('CO-5', { intervention: true, interventionSince: since }),
}
registerEndpoint('/api/pm/agents', () => agents)
registerEndpoint('/api/pm/coordinators', () => [])

const pane = (n: number, status: string) => ({ id: `w1:p${n}`, workspace: 'w1', tab: `w1:t${n}`, cwd: '/w', agent: 'claude', status, coreAddress: `host/t${n}`, preview: 'Done' }) as unknown as Pane
const publish = (...status: string[]) => {
  const panes = status.map((s, i) => pane(i + 1, s))
  herdrState.value = { ok: true, panes, workspaces: [{ id: 'w1', label: 'w', tabs: panes.map((p, i) => ({ id: p.tab, label: '', number: i + 1 })) }] } as unknown as typeof herdrState.value
}
let w: Awaited<ReturnType<typeof mountSuspended>> | null = null
afterEach(() => { w?.unmount(); w = null; showWaiting.value = false; homeListReady.value = false; homeGroupBy.value = 'status'; taskAgents.value = {}; herdrState.value = { ok: false, workspaces: [], panes: [] } })

it('names the tasks holding a merge and dates Your turn from the request, not the idle pane', async () => {
  homeListReady.value = true
  publish('idle', 'done', 'working', 'idle', 'idle', 'idle')
  const pass = { template: '<div><slot /></div>' }
  w = await mountSuspended(HomeView, { global: { stubs: { UContextMenu: pass, UTooltip: pass, AlfredRow: true, ReviewCard: true, CoordinatorsSection: true } } })
  await vi.waitFor(() => expect(w!.find('.ready [data-pane="w1:p6"]').text()).toContain('Title CO-5'))
  showWaiting.value = true
  await nextTick()
  expect(w.find('.waiting [data-pane="w1:p5"]').text()).toContain('Waiting for CO-2, CO-3')
  expect(w.find('.blocked [data-pane="w1:p6"] .card-age').text()).toBe('12 min')
  publish('idle', 'done', 'working', 'idle', 'idle', 'working')
  await nextTick()
  expect(w.find('.working [data-pane="w1:p6"]').exists()).toBe(true)
})

it('lists a task\'s resting agent that waits for CI or a review under Waiting, with the reason and how long', async () => {
  homeListReady.value = true
  publish('idle', 'done', 'working', 'idle')
  const pass = { template: '<div><slot /></div>' }, none = { template: '<div />' }
  w = await mountSuspended(HomeView, { global: { stubs: { UContextMenu: pass, UTooltip: pass, AlfredRow: none, ReviewCard: none, CoordinatorsSection: none } } })
  const groups = () => w!.findAll('[data-testid="agent-subgroup"]').map(s => [s.find('h3 .group-name').text(), ...s.findAll('.card').map(c => c.attributes('data-pane'))])
  const counters = () => w!.findAll('.stats .stat').map(s => `${s.find('b .sr-only').text()} ${s.find(':scope > span').text()}`)
  // Off: as before.
  await vi.waitFor(() => expect(groups()).toEqual([['Working', 'w1:p3'], ['Ready', 'w1:p2', 'w1:p4']]))
  expect(w.text()).not.toContain('CI checks pending')
  expect(counters()).toEqual(['0 your turn', '1 working', '2 ready'])

  showWaiting.value = true
  await nextTick()
  // The waiting worker leads its task's row, not its reviewer in reserve. Work under way wins.
  expect(groups()).toEqual([['Working', 'w1:p3'], ['Waiting', 'w1:p1'], ['Ready', 'w1:p4']])
  expect(counters()).toEqual(['0 your turn', '1 working', '1 waiting', '1 ready'])
  const card = () => w!.find('.card[data-pane="w1:p1"]')
  expect(card().find('.card-age').text()).toBe('12 min')
  expect(card().find('[data-testid="task-agent-line"]').text()).toBe('dev · CI checks pending')
  expect(card().find('.card-state').attributes('aria-label')).toBe('Waiting')

  // A question always wins; the other agent comes to rest.
  publish('blocked', 'done', 'idle', 'idle')
  await nextTick()
  expect(groups()).toEqual([['Your turn', 'w1:p1'], ['Waiting', 'w1:p3'], ['Ready', 'w1:p4']])
  expect(w.find('.card[data-pane="w1:p3"] [data-testid="task-agent-line"]').text()).toBe('dev · Review pending')
  homeGroupBy.value = 'project'
  await nextTick()
  expect(w.findAll('[data-testid="agent-status"]').map(s => s.text())).toEqual(['Your turn1', 'Waiting1', 'Ready1'])
})
