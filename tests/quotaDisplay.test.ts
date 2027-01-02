import { describe, expect, it } from 'vitest'
import { quotaDailyBudget, quotaLevel, quotaPeriodPassed, quotaShown, readQuotaDisplay, STALE_MS } from '../app/utils/quotas'

const now = 1_000_000
const day = 86_400_000

describe('quota period passed', () => {
  const week = { used: 90, resetsAt: now + 5 * day, minutes: 10080 }
  it('keeps fractional weekly progress and clamps before the start', () => {
    expect(quotaPeriodPassed(week, now, 'week')).toBeCloseTo(200 / 7)
    expect(quotaPeriodPassed({ ...week, minutes: 0 }, now - 3 * day, 'week')).toBe(0)
  })
  it('uses the calendar month ending at reset for Gemini’s 30-day default, but respects a supplied duration', () => {
    const month = { used: 10, resetsAt: Date.UTC(2028, 2, 1), minutes: 43200 }
    const halfway = month.resetsAt - 14.5 * day
    expect(quotaPeriodPassed(month, halfway, 'month')).toBe(50)
    expect(quotaPeriodPassed({ ...month, minutes: 28 * 1440 }, month.resetsAt - 14 * day, 'month')).toBe(50)
  })
  it('caps a past reset at 100%', () => {
    expect(quotaPeriodPassed(week, week.resetsAt + day, 'week')).toBe(100)
  })
  it('returns no share without a reset', () => {
    expect(quotaPeriodPassed({ ...week, resetsAt: null }, now, 'week')).toBeNull()
  })
})

describe('quota daily budget', () => {
  const week = { used: 87, resetsAt: now + 2.1 * day, minutes: 10080 }
  it('rounds after dividing by fractional days and caps the last day at what remains', () => {
    expect(quotaDailyBudget(week, now, now)).toBe(6)
    expect(quotaDailyBudget({ ...week, resetsAt: now + day / 4 }, now, now)).toBe(13)
    expect(quotaDailyBudget({ ...week, used: 0, resetsAt: now + 7 * day }, now, now)).toBe(14)
  })
  it('distinguishes exhausted from a small positive allowance', () => {
    expect(quotaDailyBudget({ ...week, used: 100 }, now, now)).toBe(0)
    expect(quotaDailyBudget({ ...week, used: 99.9 }, now, now)).toBeGreaterThan(0)
  })
  it('omits estimates for stale readings, placeholders and unknown or elapsed resets', () => {
    expect(quotaDailyBudget(week, now - STALE_MS - 1, now)).toBeNull()
    expect(quotaDailyBudget({ ...week, minutes: 1 }, now - 61_000, now)).toBeNull()
    expect(quotaDailyBudget({ ...week, fresh: true }, now, now)).toBeNull()
    for (const resetsAt of [null, now, now - 1]) expect(quotaDailyBudget({ ...week, resetsAt }, now, now)).toBeNull()
  })
})

describe('quota display: remaining or used', () => {
  it('Remaining by default, Used on request', () => {
    expect(readQuotaDisplay(null)).toBe('left')
    expect(readQuotaDisplay('bizarre')).toBe('left')
    expect(readQuotaDisplay('used')).toBe('used')
  })
  it('converts the remaining share into the used share', () => {
    const w = { used: 32.4, resetsAt: now + 3600000 }
    expect(quotaShown(w, now, 'left')).toBe(68)
    expect(quotaShown(w, now, 'used')).toBe(32)
    // Exhausted session: 0 % remaining, 100 % used.
    expect(quotaShown({ used: 100, resetsAt: now + 60000 }, now, 'used')).toBe(100)
    // Window reset since the reading: nothing used.
    expect(quotaShown({ used: 90, resetsAt: now - 1 }, now, 'used')).toBe(0)
  })
  it('keeps the alert tied to what remains, whatever the display', () => {
    expect(quotaLevel({ used: 95, resetsAt: now + 60000 }, now)).toBe('hi')
    expect(quotaLevel({ used: 5, resetsAt: now + 60000 }, now)).toBe('lo')
  })
})
