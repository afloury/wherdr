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
const step = 300_000
const requests: Record<string, unknown>[] = []
const ranges = () => requests.map(q => q.range)
let fail = false, answer = top
let held: Promise<void> | undefined, heldTask: Promise<void> | undefined
const now = vi.fn(() => ({ lines: [], apart: [] }))
registerEndpoint('/api/pm/usage', now)
registerEndpoint('/api/pm/usage-history', async (e) => {
  const query = getQuery(e)
  requests.push(query)
  if (query.id === 'WEB-1') await heldTask
  if (fail) { setResponseStatus(e, 400); return { error: 'History unavailable' } }
  if (query.range === '7d' && held) { await held; return { from: 0, to: 1, step, top: [{ ...top[0], id: 'LATE-1' }], points: [] } }
  // Half hours with a break: the reading at 0:25, then the one at 0:55.
  if (query.range === '7d') return { from: 0, to: step * 24, step: step * 6, top: answer, points: query.id ? [5, 11].map(i => ({ at: step * i, to: step * (i + 1), mb: 1024, mbPeak: 2048 })) : [] }
  const points = query.id ? [1, 2, 4, 5, 7].map(i => ({ at: step * i, to: step * (i + 1), mb: 1024, mbPeak: 2048, cores: 1, coresPeak: 3 })) : []
  return { from: 123, to: step * 8, step, top: answer, points }
})
let w: VueWrapper
afterEach(() => {
  w?.unmount()
  vi.useRealTimers()
  now.mockClear()
  usageHistoryDaysSetting.value = 0
  requests.length = 0
  fail = false
  answer = top
  held = heldTask = undefined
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
  expect(requests).toEqual([])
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
  w = await mountSuspended(UsageHistory, { props: { project: 'DEMO' } })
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
  w = await mountSuspended(UsageHistory, { props: { project: 'DEMO' } })
  await vi.waitFor(() => expect(rows()).toHaveLength(3))
  try {
    await w.get('[data-value="7d"]').trigger('click')
    await vi.waitFor(() => expect(ranges().at(-1)).toBe('7d'))
    expect(rows()).toHaveLength(3)
    await w.get('[data-value="30d"]').trigger('click')
    await vi.waitFor(() => expect(ranges().at(-1)).toBe('30d'))
  } finally { gate.resolve() }
  await flushPromises()
  expect(w.text()).not.toContain('LATE-1')
  usageHistoryDaysSetting.value = 7
  await vi.waitFor(() => expect(ranges().at(-1)).toBe('24h'))
  expect(w.text()).not.toContain('30 days')
})

it('retries a failed read, then says when a period has no reading', async () => {
  usageHistoryDaysSetting.value = 7
  fail = true
  w = await mountSuspended(UsageHistory, { props: { project: 'DEMO' } })
  await vi.waitFor(() => expect(w.text()).toContain('History unavailable'))
  fail = false
  answer = []
  await w.get('[role="alert"] button').trigger('click')
  await vi.waitFor(() => expect(w.text()).toContain('No readings in this period.'))
  expect(requests).toEqual([{ range: '24h' }, { range: '24h' }])
})

const mountHistory = () => mountSuspended(UsageHistory, { props: { project: 'DEMO' } })
const key = (k = 'ArrowLeft') => w.get('svg[role="img"]').trigger('keydown', { key: k })
const reading = () => w.get('[aria-live]').text()

it('charts the coordinator’s highest peak, breaks the lines at gaps and reads a gap from the keyboard', async () => {
  usageHistoryDaysSetting.value = 7
  w = await mountHistory()
  await vi.waitFor(() => expect(w.findAll('svg[role="img"]')).toHaveLength(2))
  expect(requests).toEqual([{ range: '24h' }, { range: '24h', id: 'DEMO', machine: 'host-a' }])
  for (const svg of w.findAll('svg[role="img"]')) {
    expect(svg.findAll('rect')).toHaveLength(2)
    expect(svg.get('path').attributes('d')!.match(/[ML]/g)).toEqual(['M', 'L', 'M', 'L'])
  }
  await key()
  expect(reading()).toContain('No reading')
  await key()
  expect(reading()).toContain('Average 1.0 GB, 1.0 cores · Peak 2.0 GB, 3.0 cores')
  // The end of the period is not a gap.
  await key('ArrowRight')
  await key('ArrowRight')
  await key('ArrowRight')
  expect(reading()).toContain('Average 1.0 GB')
})

it('never joins two points across a break in wider steps', async () => {
  usageHistoryDaysSetting.value = 7
  w = await mountHistory()
  await w.get('[data-value="7d"]').trigger('click')
  await vi.waitFor(() => expect(w.get('svg[role="img"]').findAll('rect')).toHaveLength(4))
  expect(w.get('svg[role="img"]').findAll('path')).toHaveLength(0)
  await key()
  expect(reading()).toContain('No reading')
  await key()
  expect(reading()).toContain('Average 1.0 GB')
})

it('charts a tapped row, keeps it across periods and ignores a late answer of an earlier choice', async () => {
  usageHistoryDaysSetting.value = 7
  const gate = Promise.withResolvers<void>()
  heldTask = gate.promise
  w = await mountHistory()
  const chosen = () => w.get('h3').text()
  const row = (i: number) => w.findAll('button.row')[i]!
  await vi.waitFor(() => expect(chosen()).toContain('host-a'))
  try {
    await row(0).trigger('click')
    await vi.waitFor(() => expect(requests.at(-1)).toEqual({ range: '24h', id: 'WEB-1', machine: 'host-a' }))
    await row(2).trigger('click')
    await vi.waitFor(() => expect(chosen()).toContain('laptop'))
  } finally { gate.resolve() }
  await flushPromises()
  expect(chosen()).toContain('laptop')
  expect(row(2).attributes('aria-pressed')).toBe('true')
  await w.get('[data-value="7d"]').trigger('click')
  await vi.waitFor(() => expect(requests.at(-1)).toEqual({ range: '7d', id: 'DEMO', machine: 'laptop' }))
})
