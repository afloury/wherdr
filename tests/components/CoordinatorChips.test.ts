// #1174: an active coordinator row's chips: one line, '+n' unfolds the rest (Less folds them back), a tap opens the task.
import { afterEach, expect, it, vi } from 'vitest'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { nextTick } from 'vue'
import CoordinatorChips from '~/components/CoordinatorChips.vue'
import type { WorkChip } from '~/utils/coordinatorChips'

const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }))
mockNuxtImport('navigateTo', () => navigate)

const chip = (n: number, more: Partial<WorkChip> = {}): WorkChip => ({ key: `ABC-${n}`, task: `ABC-${n}`, shown: `ABC-${n}`, step: 'work', machine: 'laptop', where: 'laptop', waiting: false, title: 'Fix the checkout', pane: `p${n}`, ...more })
// jsdom lays nothing out: each chip 60 px, '+n' 24 px, a 200 px line.
const size = (el: HTMLElement, key: 'offsetWidth' | 'clientWidth') => (key === 'clientWidth' ? 200 : el.classList.contains('wmore') ? 24 : 60)
const layOut = () => (['offsetWidth', 'clientWidth'] as const).forEach(key => vi.spyOn(HTMLElement.prototype, key, 'get').mockImplementation(function (this: HTMLElement) { return size(this, key) }))
afterEach(() => { navigate.mockReset(); vi.restoreAllMocks(); document.body.innerHTML = '' })

it('shows what fits on one line, +n unfolds the rest and Less folds them back', async () => {
  const w = await mountSuspended(CoordinatorChips, { props: { chips: [1, 2, 3, 4].map(n => chip(n)) } })
  // Measured again when the chips change.
  layOut()
  await w.setProps({ chips: [1, 2, 3, 4, 5].map(n => chip(n)) })
  const ids = () => w.findAll('[data-testid="coordinator-chip"]').map(c => c.find('b').text())
  const more = () => w.find('[data-testid="coordinator-chips-more"]')
  await vi.waitFor(() => expect(ids()).toEqual(['ABC-1', 'ABC-2']))
  expect(more().text()).toBe('+3')
  expect(w.find('.wchips').classes()).not.toContain('open')
  await more().trigger('click')
  expect(ids()).toEqual(['ABC-1', 'ABC-2', 'ABC-3', 'ABC-4', 'ABC-5'])
  expect(w.find('.wchips').classes()).toContain('open')
  expect(more().text()).toBe('Less')
  await more().trigger('click')
  await nextTick()
  await vi.waitFor(() => expect(ids()).toEqual(['ABC-1', 'ABC-2']))
  w.unmount()
}, 60_000) // the file's first mount starts the Nuxt app

it('a chip opens its task\'s sheet, or the conversation of an agent with no task known', async () => {
  layOut()
  const w = await mountSuspended(CoordinatorChips, { props: { chips: [chip(1, { task: undefined, waiting: true })] } })
  const c = w.find('[data-testid="coordinator-chip"]')
  expect(c.attributes('title')).toBe('ABC-1 · Fix the checkout · work on laptop')
  expect(c.classes()).toContain('waiting')
  expect(w.find('[data-testid="coordinator-chips-more"]').exists()).toBe(false)
  await c.trigger('click')
  expect(navigate).toHaveBeenCalledWith('/a/p1')
  w.unmount()
})
