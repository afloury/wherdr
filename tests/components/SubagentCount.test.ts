import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { defineComponent, nextTick } from 'vue'
import type { Pane, Subagent } from '#shared/types'
import SubagentCount from '~/components/SubagentCount.vue'
import { cachedAt, connecting, herdrState } from '~/composables/useHerdr'
import { taskAgents } from '~/composables/useTaskAgents'
import { showSubagents } from '~/composables/useSubagents'

const stubs = { AppSheet: { props: ['title'], template: '<aside><h2>{{ title }}</h2><slot /></aside>' } }
const pane: Pane = { id: 'w1:p1', workspace: 'w1', tab: 'w1:t1', tabLabel: null, agent: 'claude', name: null, label: null, status: 'working', title: null, cwd: null, agentSession: null, coreAddress: 't1' }
const child: Subagent = { id: 'a', name: 'Storage', running: true, startedAt: 0 }
const pair = [child, { ...child, id: 'b', name: 'Theme' }]
const live = (...panes: Pane[]) => { herdrState.value = { ok: true, workspaces: [], panes } }
beforeEach(() => { showSubagents.value = true })
afterEach(() => {
  showSubagents.value = false
  cachedAt.value = null
  herdrState.value = { ok: false, workspaces: [], panes: [] }
  taskAgents.value = {}
  vi.useRealTimers()
})

it('hides live reports and dismisses open details when disabled', async () => {
  live({ ...pane, subagents: pair })
  showSubagents.value = false
  const w = await mountSuspended(SubagentCount, { props: { panes: [pane], title: 'Demo' }, global: { stubs } })
  try {
    expect(w.text()).toBe('')
    showSubagents.value = true
    await nextTick()
    await w.get('[role="button"]').trigger('click')
    expect(w.get('aside').text()).toContain('Storage')
    showSubagents.value = false
    await nextTick()
    expect(w.text()).toBe('')
    showSubagents.value = true
    await nextTick()
    expect(w.text()).toBe('[2]')
  } finally { w.unmount() }
})

it('opens the task from a role count, once per child per pane, with only the running branches and a ticking age', async () => {
  vi.useFakeTimers()
  const storage = { ...child, parentId: 'styles', activity: 'Saving the selection', startedAt: Date.now() - 68_000, model: 'Small' }
  const review = { ...pane, coreAddress: 't2', id: 'w1:p2', subagents: [{ ...child, name: 'Contrast' }] }
  taskAgents.value = {
    t1: { task: 'AC-7', shown: 'AC-7', title: 'Theme', role: 'dev' },
    t2: { task: 'AC-7', shown: 'AC-7', title: 'Theme', role: 'review' },
  }
  live({ ...pane, subagents: [
    storage, storage, { ...child, id: 'b', name: 'Theme' },
    { ...child, id: 'styles', name: 'Styles', running: false, activity: 'Old activity' },
    { ...child, id: 'other', name: 'Finished', running: false },
  ] }, review)
  const w = await mountSuspended(SubagentCount, { props: { panes: [pane], groupedPanes: [pane, review, review], title: 'AC-7' }, global: { stubs } })
  try {
    expect(w.text()).toBe('[2]')
    await w.get('[role="button"]').trigger('click')
    expect(w.get('h2').text()).toBe('AC-7 · Sub-agents [3]')
    expect(w.findAll('h3').map(h => h.text())).toEqual(['dev', 'review'])
    expect(w.findAll('strong').map(n => n.text())).toEqual(['Styles', 'Storage', 'Theme', 'Contrast'])
    expect(w.text()).toContain('Not running')
    expect(w.text()).not.toContain('Old activity')
    expect(w.get('.nested').text()).toContain('Saving the selection')
    expect(w.get('.nested small').text()).toBe('Small')
    expect(w.findAll('time').map(t => t.text())).toEqual(['1m 08s'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(w.get('time').text()).toBe('1m 09s')
    live({ ...pane, subagents: [child] }, review)
    await nextTick()
    expect(w.find('[role="button"]').exists()).toBe(false)
    expect(w.get('h2').text()).toBe('AC-7 · Sub-agents [2]')
    expect(w.findAll('strong').map(n => n.text())).toEqual(['Storage', 'Contrast'])
    live(review)
    await nextTick()
    expect(w.text()).toBe('')
  } finally { w.unmount() }
})

it('distinguishes an unavailable live count from a missing report, known zero, cached state or an offline machine', async () => {
  const remote = { ...pane, machine: 'demo', subagents: pair }
  live(pane)
  const w = await mountSuspended(SubagentCount, { props: { panes: [remote], title: 'Demo' }, global: { stubs } })
  try {
    expect(w.text()).toBe('')
    live({ ...remote, subagents: null })
    await nextTick()
    expect(w.text()).toBe('[not available]')
    await w.get('[role="button"]').trigger('click')
    expect(w.get('aside').text()).toContain('Sub-agents not available')
    live(remote)
    await nextTick()
    expect(w.get('strong').text()).toBe('Storage')
    cachedAt.value = Date.now()
    await nextTick()
    expect(w.text()).toBe('')
    cachedAt.value = null
    herdrState.value = { ...herdrState.value, machines: [{ key: 'demo', label: 'Demo', local: false, status: 'offline', error: null }] }
    await nextTick()
    expect(w.text()).toBe('')
    live(remote)
    await nextTick()
    expect(w.text()).toBe('[2]')
    live({ ...remote, subagents: [child, child] })
    await nextTick()
    expect(w.text()).toBe('')
    live({ ...remote, subagents: [] })
    await nextTick()
    expect(w.text()).toBe('')
  } finally { w.unmount() }
})

it('waits for fresh state before showing a saved online roster during reconnect', async () => {
  const previous = connecting.value
  const saved = { ...pane, subagents: pair }
  live(saved)
  cachedAt.value = Date.now() - 86_400_000
  connecting.value = true
  try {
    const w = await mountSuspended(SubagentCount, { props: { panes: [saved], title: 'Demo' }, global: { stubs } })
    try {
      expect(w.find('[role="button"]').exists()).toBe(false)
      cachedAt.value = null
      await nextTick()
      expect(w.text()).toBe('[2]')
    } finally { w.unmount() }
  } finally { connecting.value = previous }
})

it.each(['click', 'keydown.enter', 'keydown.space'])('opens with %s without activating the enclosing card', async (event) => {
  live({ ...pane, coordinator: true, subagents: pair })
  const card = vi.fn()
  const w = await mountSuspended(defineComponent({
    components: { SubagentCount }, setup: () => ({ pane, card }),
    template: '<div @pointerdown="card" @click="card" @keydown="card"><SubagentCount :panes="[pane]" title="Demo" /></div>',
  }), { global: { stubs } })
  try {
    const count = w.get('[role="button"]')
    expect(count.attributes('aria-label')).toContain('2 running sub-agents')
    await count.trigger('pointerdown')
    await count.trigger(event)
    expect(w.get('h3').text()).toBe('Coordinator')
    expect(card).not.toHaveBeenCalled()
  } finally { w.unmount() }
})
