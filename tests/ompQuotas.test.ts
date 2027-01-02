import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ompReadings, startOmpQuotas } from '../server/utils/ompQuotas'

const { execFile, loadSettings, onSettingsChange, unsubscribe } = vi.hoisted(() => {
  const unsubscribe = vi.fn()
  return {
    execFile: vi.fn(), unsubscribe,
    loadSettings: vi.fn<() => Promise<{ showQuotas?: string }>>(),
    onSettingsChange: vi.fn((_fn: (patch: { showQuotas: string }) => void) => unsubscribe),
  }
})
vi.mock('node:child_process', () => ({ execFile }))
vi.mock('../server/utils/settings', () => ({ loadSettings, onSettingsChange }))

let stop: (() => void) | undefined
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('WHERDR_OMP_QUOTAS', '1')
  loadSettings.mockResolvedValue({})
})
afterEach(() => {
  stop?.()
  stop = undefined
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

const id = '00000000-0000-0000-0000-000000000001'
const week = 604800000
function limit(id: string, durationMs = week, usedFraction = 0.25) {
  return { id, window: { durationMs, resetsAt: 50000 }, amount: { usedFraction } }
}
function report(provider: string, limits: unknown[], fetchedAt = 100, accountId = id) {
  return { provider, limits, fetchedAt, metadata: { accountId, email: 'discard-me' } }
}

it('keeps only account windows and a fingerprint, never raw account data', async () => {
  stop = startOmpQuotas()
  await vi.advanceTimersByTimeAsync(0)
  execFile.mock.lastCall![3](null, JSON.stringify({ reports: [
    report('anthropic', [limit('anthropic:5h', 18000000), limit('anthropic:7d')]),
    report('openai-codex', [limit('openai-codex:primary', 18000000), limit('openai-codex:secondary')]),
    report('zai', [limit('zai:credits:5h', 18000000), limit('zai:credits:1w')]),
    report('anthropic', [limit('anthropic:7d:sonnet')]),
    report('github-copilot', [limit('anthropic:7d')]),
  ] }))
  const five = { used: 25, minutes: 300, resetsAt: 50000 }
  const weekly = { ...five, minutes: 10080 }
  const fingerprint = expect.stringMatching(/^[a-f0-9]{16}$/)
  expect(ompReadings()).toEqual([
    { agent: 'claude', fingerprint, q: { at: 100, five, week: weekly } },
    { agent: 'codex', fingerprint, q: { at: 100, five: null, week: weekly } },
    { agent: 'glm', fingerprint: null, q: { at: 100, five, week: weekly } },
  ])
})

it('reads only the Gemini monthly allowance, without account or model details', async () => {
  stop = startOmpQuotas()
  await vi.advanceTimersByTimeAsync(0)
  const monthly = { id: 'monthly', amount: { usedFraction: 0.375 }, window: { resetsAt: 9000 }, modelUsages: [{ share: 0.8 }] }
  execFile.mock.lastCall![3](null, JSON.stringify({ reports: [
    report('google-ai-ultra', [limit('daily', 86400000), monthly]),
    report('google', [monthly]),
    report('google-ai-ultra', [{ ...monthly, amount: { usedFraction: 'unknown' } }, limit('monthly', 0)]),
  ] }))
  expect(ompReadings()).toEqual([
    { agent: 'gemini', fingerprint: null, q: { at: 100, five: null, week: null, month: { used: 37.5, resetsAt: 9000, minutes: 43200 } } },
  ])
})

it('keeps Gemini through failed or malformed checks but drops it on sign-out', async () => {
  stop = startOmpQuotas()
  await vi.advanceTimersByTimeAsync(0)
  execFile.mock.lastCall![3](null, JSON.stringify({ reports: [
    report('google-ai-ultra', [{ id: 'monthly', amount: { usedFraction: 0 }, window: { id: 'monthly' } }]),
  ] }))
  vi.advanceTimersByTime(600000)
  execFile.mock.lastCall![3](new Error('timeout'))
  vi.advanceTimersByTime(600000)
  execFile.mock.lastCall![3](null, '{}')
  expect(ompReadings()[0]?.q.month).toEqual({ used: 0, resetsAt: null, minutes: 43200 })
  vi.advanceTimersByTime(600000)
  execFile.mock.lastCall![3](null, '{"reports":[]}')
  expect(ompReadings()).toEqual([])
})

it('retains each account across failures and older readings without mixing windows', async () => {
  stop = startOmpQuotas()
  await vi.advanceTimersByTimeAsync(0)
  const first = report('anthropic', [limit('anthropic:7d')])
  const second = report('anthropic', [limit('anthropic:7d')], 200, id.replace(/1$/, '2'))
  execFile.mock.lastCall![3](null, JSON.stringify({ reports: [first, second] }))
  vi.advanceTimersByTime(600000)
  execFile.mock.lastCall![3](null, JSON.stringify({ reports: [
    report('anthropic', [limit('anthropic:5h', 18000000)], 150), { ...second, fetchedAt: 120 },
  ] }))
  vi.advanceTimersByTime(600000)
  execFile.mock.lastCall![3](new Error('timeout'))
  vi.advanceTimersByTime(600000)
  execFile.mock.lastCall![3](null, '{')
  expect(ompReadings().map(r => [r.q.at, r.q.week?.used])).toEqual([[150, undefined], [200, 25]])
})

it('requires local opt-in, follows live settings over startup, and cancels pending reads', async () => {
  vi.stubEnv('WHERDR_OMP_QUOTAS', undefined)
  startOmpQuotas()
  expect(onSettingsChange).not.toHaveBeenCalled()
  vi.stubEnv('WHERDR_OMP_QUOTAS', '1')
  stop = startOmpQuotas()
  const change = onSettingsChange.mock.lastCall![0]
  change({ showQuotas: '0' })
  await vi.advanceTimersByTimeAsync(600000)
  expect(execFile).not.toHaveBeenCalled()
  change({ showQuotas: '1' })
  const pending = execFile.mock.lastCall!
  vi.advanceTimersByTime(600000)
  expect(execFile).toHaveBeenCalledTimes(1)
  change({ showQuotas: '0' })
  expect(pending[2].timeout).toBe(30000)
  expect(pending[2].signal.aborted).toBe(true)
  change({ showQuotas: '1' })
  pending[3](null, JSON.stringify({ reports: [report('anthropic', [limit('anthropic:7d')])] }))
  expect(ompReadings()).toEqual([])
  stop?.()
  stop = undefined
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(execFile.mock.lastCall![2].signal.aborted).toBe(true)
  vi.advanceTimersByTime(600000)
  expect(execFile).toHaveBeenCalledTimes(2)
})
