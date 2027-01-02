// Group by on Home's agent list: one Agents section, its sub-groups per state, or per project with its states inside.
import { afterEach, expect, it, vi } from 'vitest'
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { nextTick } from 'vue'
import HomeView from '~/components/HomeView.vue'
import { herdrState, homeGroupBy } from '~/composables/useHerdr'
import { showSubagents } from '~/composables/useSubagents'
import type { Pane } from '#shared/types'

registerEndpoint('/api/pm/overview', () => ({ enabled: true, projects: [], templates: [] }))
registerEndpoint('/api/pm/agents', () => Object.fromEntries(herdrState.value.panes.filter(p => p.task).map(p =>
  [p.coreAddress, { task: p.task, shown: p.task, title: 'a task', role: p.role === 'reviewer' ? 'review' : 'dev' }])))
registerEndpoint('/api/pm/coordinators', () => [
  { project: 'WS', name: 'suite', workspace: { working: 0, waiting: [], members: [{ key: 'WA', name: 'web-app', working: 0, waiting: [] }] } },
  { project: 'CO', name: 'co-app' },
])

const pane = (n: number, status: string, task?: string) => ({ id: `w1:p${n}`, workspace: 'w1', tab: `w1:t${n}`, cwd: '/w', agent: 'claude', status, task, coreAddress: `host/t${n}` }) as unknown as Pane
let w: Awaited<ReturnType<typeof mountSuspended>> | null = null
afterEach(() => { w?.unmount(); w = null; showSubagents.value = false; homeGroupBy.value = 'status'; herdrState.value = { ok: false, workspaces: [], panes: [] } })

async function mountHome(panes: Pane[]) {
  showSubagents.value = true
  herdrState.value = { ok: true, panes, workspaces: [{ id: 'w1', label: 'w', tabs: panes.map((p, i) => ({ id: p.tab, label: '', number: i + 1 })) }] } as unknown as typeof herdrState.value
  const pass = { template: '<div><slot /></div>' }, none = { template: '<div />' }
  w = await mountSuspended(HomeView, { global: { stubs: {
    UContextMenu: pass, UTooltip: pass, AlfredRow: none, ReviewCard: none, CoordinatorsSection: none,
    AgentCard: { props: ['pane'], template: '<i class="row">{{ pane.id }}</i>' },
    AppSheet: { template: '<aside><slot /></aside>' },
  } } })
  return w
}

it('groups by status, or by project and status, kept on this device', async () => {
  const w = await mountHome([pane(1, 'working', 'CO-1'), pane(2, 'done', 'WA-1'), pane(3, 'working', 'WA-2'), pane(4, 'idle')])
  const sections = () => w!.findAll('[data-testid="agent-subgroup"]').map(s => [s.find('h3 .group-name').text(), s.find('h3 .count').text(), ...s.findAll('[data-testid="agent-status"], .row').map(x => x.text())])
  const squares = () => w!.findAll('[data-testid="agent-section"] .card-state').map(s => [s.element.parentElement!.tagName, s.classes()[1]])
  const groupBy = () => w!.find('[data-testid="home-group-by"]').text()
  await vi.waitFor(() => expect(sections()).toEqual([['Working', '2', 'w1:p1', 'w1:p3'], ['Ready', '2', 'w1:p2', 'w1:p4']]))
  expect(w.findAll('[data-testid="agent-section"] h2').map(h => h.find('.group-name').text() + h.find('.count').text())).toEqual(['Agents4'])
  expect(w.find('[data-testid="agent-section"] h2 [data-testid="subagent-count"]').exists()).toBe(false)
  expect(groupBy()).toBe('Group by: Status')
  // Ready: the unread (p2) then the read (p4), in one list with no Unread / Read sub-label.
  const ready = w.findAll('[data-testid="agent-subgroup"]')[1]!
  expect(ready.findAll('.card-list')).toHaveLength(1)
  expect(ready.text()).not.toMatch(/\b(Unread|Read)\b/)
  // One square per status heading, in its color; Ready's hollow.
  expect(squares()).toEqual([['H3', 'working'], ['H3', 'idle']])
  const sorts = () => w!.findAll('[data-testid="ready-sort"]').map(b => b.element.closest('h3, h4')!.textContent!.trim())
  expect(sorts()).toEqual(['Ready2'])

  homeGroupBy.value = 'project'
  await nextTick()
  await vi.waitFor(() => expect(sections()).toEqual([
    ['web-app', '2', 'Working1', 'w1:p3', 'Ready1', 'w1:p2'], ['co-app', '1', 'Working1', 'w1:p1'], ['No project', '1', 'Ready1', 'w1:p4'],
  ]))
  expect(groupBy()).toBe('Group by: Project & status')
  expect(squares()).toEqual([['H4', 'working'], ['H4', 'idle'], ['H4', 'working'], ['H4', 'idle']])
  // The Ready sort stays reachable: on each project's Ready heading.
  expect(sorts()).toEqual(['Ready1', 'Ready1'])
  expect(localStorage.getItem('homeGroupBy')).toBe('project')
})

const child = { id: 'a', name: 'Styles', running: true, startedAt: 0 }

it('does not combine singleton rows or count the known half of an unavailable task', async () => {
  const w = await mountHome([
    { ...pane(2, 'working', 'WA-1'), subagents: [child] },
    { ...pane(3, 'working', 'WA-3'), subagents: [child] },
    { ...pane(5, 'working', 'WA-2'), subagents: [child, { ...child, id: 'b' }] },
    { ...pane(6, 'idle', 'WA-2'), role: 'reviewer', subagents: null },
  ])
  const section = w.get('[data-testid="agent-section"]')
  await vi.waitFor(() => expect(section.get('h2 .count').text()).toBe('3'))
  expect(section.get('h3 .count').text()).toBe('3')
  homeGroupBy.value = 'project'
  await vi.waitFor(() => expect(section.get('h3 .group-name').text()).toBe('web-app'))
  expect(section.findAll('h2 .count, h3 .count, h4 .count').map(n => n.text())).toEqual(['3', '3', '3'])
})

it('sums visible rows and opens only their children, including one per role on a folded task', async () => {
  const w = await mountHome([
    { ...pane(1, 'working', 'CO-1'), subagents: null },
    { ...pane(2, 'idle', 'WA-1'), subagents: [{ ...child, name: 'Storage' }] },
    { ...pane(3, 'idle', 'WA-3'), subagents: [{ ...child, name: 'Layout' }] },
    { ...pane(4, 'idle'), subagents: [{ ...child, running: false }] },
    { ...pane(5, 'working', 'WA-2'), subagents: [child, child] },
    { ...pane(6, 'idle', 'WA-2'), role: 'reviewer', subagents: [{ ...child, name: 'Contrast' }] },
    { ...pane(7, 'working', 'CO-2'), subagents: [{ ...child, name: 'Search' }, { ...child, id: 'b', name: 'Index' }] },
  ])
  const headings = () => w.findAll('[data-testid="agent-subgroup"] h3, [data-testid="agent-status"]').map(h => {
    const badge = h.find('[data-testid="project-badge"]')
    return h.text().slice(badge.exists() ? badge.text().length : 0).replace(/\s+/g, '')
  })
  const agents = w.get('[data-testid="agent-section"] h2 .count')
  await vi.waitFor(() => expect(headings()).toEqual(['Working3[4]', 'Ready3']))
  expect(agents.text()).toMatch(/^6\s*\[4\]$/)
  const detail = async (selector: string) => {
    const heading = w.get(selector)
    await heading.get('[data-testid="subagent-count"]').trigger('click')
    expect(heading.text()).not.toContain('not available')
    return heading.findAll('aside strong').map(n => n.text()).sort()
  }
  expect(await detail('[data-testid="agent-section"] h2')).toEqual(['Contrast', 'Index', 'Search', 'Styles'])
  homeGroupBy.value = 'project'
  await vi.waitFor(() => expect(headings()).toEqual([
    'web-app3[2]', 'Working1[2]', 'Ready2',
    'co-app2[2]', 'Working2[2]', 'Noproject1', 'Ready1',
  ]))
  expect(await detail('[data-testid="agent-subgroup"] h3')).toEqual(['Contrast', 'Styles'])
  expect(await detail('[data-testid="agent-status"]')).toEqual(['Contrast', 'Styles'])
})
