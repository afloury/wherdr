import { afterEach, expect, it, vi } from 'vitest'
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { getQuery, setResponseStatus } from 'h3'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import CoordinatorUsageSheet from '~/components/CoordinatorUsageSheet.vue'
import UsageHistory from '~/components/UsageHistory.vue'
import { usageHistoryDaysSetting } from '~/composables/useCoordinators'
import type { UsageTop } from '#shared/pm/usageHistory'

const top: UsageTop[] = [
  { id: 'WEB-1', task: true, title: 'Update the homepage', machine: 'host-a', mb: 2048, mbPeak: 4096, cpuHours: 1, coresPeak: 2 },
  { id: 'DEMO', machine: 'host-a', mb: 1024, mbPeak: 2048, cpuHours: 8, coresPeak: 3 },
  { id: 'DEMO', machine: 'laptop', mb: 512, mbPeak: 1024 },
]
const ranges: unknown[] = []
let fail = false, answer = top
let held: Promise<void> | undefined
const now = vi.fn(() => ({ lines: [], apart: [] }))
registerEndpoint('/api/pm/usage', now)
registerEndpoint('/api/pm/usage-history', async (e) => {
  const { range } = getQuery(e)
  ranges.push(range)
  if (fail) { setResponseStatus(e, 400); return { error: 'History unavailable' } }
  if (range === '7d' && held) { await held; return { from: 0, to: 1, top: [{ ...top[0], id: 'LATE-1' }] } }
  return { from: 0, to: 1, top: answer }
})
let w: VueWrapper
afterEach(() => {
  w?.unmount()
  vi.useRealTimers()
  now.mockClear()
  usageHistoryDaysSetting.value = 0
  ranges.length = 0
  fail = false
  answer = top
  held = undefined
  document.body.innerHTML = ''
})
const rows = () => w.findAll('[data-testid="usage-top"]').map(r => r.text())

it('offers and reads nothing by default; History stops Now’s polling and goes when switched off', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  w = await mountSuspended(CoordinatorUsageSheet, { props: { open: true, project: 'DEMO', name: 'Demo' }, attachTo: document.body })
  const sheet = () => document.querySelector('[data-testid="usage-sheet"]')!
  await vi.waitFor(() => expect(sheet()?.textContent).toContain('Nothing is running.'))
  expect(sheet().textContent).not.toContain('History')
  usageHistoryDaysSetting.value = 7
  await vi.waitFor(() => expect(sheet().textContent).toContain('History'))
  expect(ranges).toEqual([])
  sheet().querySelector<HTMLElement>('[data-value="history"]')!.click()
  await vi.waitFor(() => expect(sheet().textContent).toContain('Used the most'))
  await vi.advanceTimersByTimeAsync(30_000)
  expect(now).toHaveBeenCalledTimes(1)
  usageHistoryDaysSetting.value = 0
  await vi.waitFor(() => expect(sheet().textContent).toContain('Nothing is running.'))
  expect(sheet().textContent).not.toContain('History')
  expect(now).toHaveBeenCalledTimes(2)
})

it('ranks by memory peak, then by CPU hours', async () => {
  usageHistoryDaysSetting.value = 7
  w = await mountSuspended(UsageHistory)
  await vi.waitFor(() => expect(rows()[0]).toContain('WEB-1'))
  expect(w.text()).not.toContain('30 days')
  await w.get('[data-value="cores"]').trigger('click')
  expect(rows()[0]).toContain('8.0')
  expect(rows()[2]).toContain('–')
})

it('keeps the older answer while a period loads, ignores a late one, and offers 30 days only past 7', async () => {
  usageHistoryDaysSetting.value = 30
  const gate = Promise.withResolvers<void>()
  held = gate.promise
  w = await mountSuspended(UsageHistory)
  await vi.waitFor(() => expect(rows()).toHaveLength(3))
  try {
    await w.get('[data-value="7d"]').trigger('click')
    await vi.waitFor(() => expect(ranges.at(-1)).toBe('7d'))
    expect(rows()).toHaveLength(3)
    await w.get('[data-value="30d"]').trigger('click')
    await vi.waitFor(() => expect(ranges.at(-1)).toBe('30d'))
  } finally { gate.resolve() }
  await flushPromises()
  expect(w.text()).not.toContain('LATE-1')
  usageHistoryDaysSetting.value = 7
  await vi.waitFor(() => expect(ranges.at(-1)).toBe('24h'))
  expect(w.text()).not.toContain('30 days')
})

it('retries a failed read, then says when a period has no reading', async () => {
  usageHistoryDaysSetting.value = 7
  fail = true
  w = await mountSuspended(UsageHistory)
  await vi.waitFor(() => expect(w.text()).toContain('History unavailable'))
  fail = false
  answer = []
  await w.get('[role="alert"] button').trigger('click')
  await vi.waitFor(() => expect(w.text()).toContain('No readings in this period.'))
})
