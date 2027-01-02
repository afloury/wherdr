import { expect, it } from 'vitest'
import { homeQuotaDisplay, mergeQuotas, pacingEntries } from '../server/utils/quotas'
import { DEFAULT_PACE, paceVerdict } from '../shared/pm/pacing'
import { reviewerOut } from '../shared/pm/reviewQueue'
import { machineQuotaRows, quotaRows } from '../app/utils/quotas'

const now = 1_800_000_000_000
const fingerprint = '1111111122222222'
const other = '1111111133333333'
const five = { used: 10, resetsAt: now + 3600000, minutes: 300 }
const week = { used: 20, resetsAt: now + 86400000, minutes: 10080 }
const reading = { five, week, at: now - 1000, account: fingerprint }
const high = { five: { ...five, used: 99 }, week, at: now }

it('uses the full fingerprint and provider, never a short key, even across cached snapshots', () => {
  const a = { key: 'a', label: 'A', claude: reading, codex: null }
  const b = { key: 'b', label: 'B', claude: { ...reading, account: other }, codex: null }
  const first = mergeQuotas([a, b])
  const second = mergeQuotas([b, a])
  const omp = [
    { agent: 'claude' as const, fingerprint: other, q: high },
    { agent: 'codex' as const, fingerprint: other, q: high },
    { agent: 'claude' as const, fingerprint: null, q: high },
  ]
  expect(homeQuotaDisplay(second, omp).omp?.[0]?.account).toBe('claude:11111111')
  const display = homeQuotaDisplay(first, omp)
  expect(display.omp).toEqual([
    { agent: 'claude', account: 'claude:11111111-2', q: high },
    { agent: 'codex', identified: true, q: high }, { agent: 'claude', q: high },
  ])
  expect(JSON.stringify(display)).not.toContain(other)
})

it('uses a current fingerprint from any member of a shared Codex group', () => {
  const a = { key: 'a', label: 'A', claude: null, codex: reading }
  const b = { ...a, key: 'b', codex: { ...reading, account: null, lastAccount: fingerprint } }
  const native = mergeQuotas([a, b])
  expect(native.accounts?.[0]?.machines).toEqual(['a', 'b'])
  const omp = [{ agent: 'codex' as const, fingerprint, q: high }]
  expect(homeQuotaDisplay(native, omp).omp?.[0]?.account).toBe('codex:11111111')
  const remembered = mergeQuotas([b])
  expect(homeQuotaDisplay(remembered, omp).omp?.[0]).not.toHaveProperty('account')
  expect(homeQuotaDisplay(mergeQuotas([a]), omp).omp?.[0]?.account).toBe('codex:11111111')
})

it('does not replace a remembered Codex login with a different omp account on the same reset', () => {
  const native = mergeQuotas([{ key: 'b', label: 'B', claude: null,
    codex: { ...reading, account: null, lastAccount: other } }])
  const display = homeQuotaDisplay(native, [{ agent: 'codex', fingerprint, q: high }])
  expect(quotaRows(display, [], now).map(row => row.q.five?.used)).toEqual([99])
  expect(machineQuotaRows(display, 'b', [], now).map(row => row.q.five?.used)).toEqual([10])
})

it('does not assign an anonymous overlay to the first of two possible native accounts', () => {
  const native = mergeQuotas([fingerprint, other].map((account, i) => ({
    key: String(i), label: `Host ${i}`, claude: { ...reading, account }, codex: null,
  })))
  const display = homeQuotaDisplay(native, [{ agent: 'claude', fingerprint: null, q: high }])
  expect(quotaRows(display, [], now).map(row => row.q.five?.used)).toEqual([99])
  for (const key of ['0', '1']) expect(machineQuotaRows(display, key, [], now)[0]?.q.five?.used).toBe(10)
})

it('does not combine omp readings with each other on a weekly reset', () => {
  const display = homeQuotaDisplay({ claude: null, codex: null }, [
    { agent: 'claude', fingerprint: null, q: reading },
    { agent: 'claude', fingerprint, q: high },
  ])
  expect(quotaRows(display, [], now).map(row => row.q.five?.used)).toEqual([10, 99])
})

it('a newer 99% Home gauge cannot hold work, switch the reviewer or enter the pacing log', () => {
  const machines = [{ key: '', label: 'Local', claude: reading, codex: null }]
  const native = mergeQuotas(machines)
  const display = homeQuotaDisplay(native, [{ agent: 'claude', fingerprint, q: high }])
  expect(display.omp?.[0]?.account).toBe('claude:11111111')
  expect(native).not.toHaveProperty('omp')
  const policy = { ...DEFAULT_PACE, mode: 'free' as const }
  expect(paceVerdict(policy, high, now).go).toBe(false)
  expect(paceVerdict(policy, display.claude, now).go).toBe(true)
  expect(reviewerOut(display, 'claude', '', () => policy, now)).toBeUndefined()
  expect(pacingEntries(display, machines)).toMatchObject([{ five: 10, at: reading.at }])
})
