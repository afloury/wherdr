import { afterEach, describe, expect, it } from 'vitest'
import { resetTime, serverResetTime, validTimeZone } from '../shared/resetTime'
import { cardOf, cardStatus, statusText } from '../shared/pm/board'
import { paceGauge, paceRefusal, paceRefusalParts, paceWait } from '../shared/pm/pace'
import { DEFAULT_PACE } from '../shared/pm/pacing'
import { quotaOut, type Task } from '../shared/pm/run'

const zone = process.env.TZ
const inZone = (tz: string) => { process.env.TZ = tz }
afterEach(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone })
// Intl puts a narrow no-break space before AM and PM.
const text = (at: string, now: string) => resetTime(Date.parse(at), Date.parse(now), 'en').replace(/\s/g, ' ')
const server = (at: string, now: string, tz?: string) => serverResetTime(Date.parse(at), Date.parse(now), tz).replace(/\s/g, ' ').replace(/,/g, '')

describe('resetTime in Auckland', () => {
  it('leaves the day out on today\'s date only, however near the reset is', () => {
    inZone('Pacific/Auckland')
    expect(text('2027-02-14T09:15+13:00', '2027-02-13T20:20+13:00')).toBe('Sun 09:15 AM')
    expect(text('2027-02-13T23:59+13:00', '2027-02-13T00:00+13:00')).toBe('11:59 PM')
    expect(text('2027-02-14T00:00+13:00', '2027-02-13T23:59+13:00')).toBe('Sun 12:00 AM')
    expect(text('2027-02-14T09:15+13:00', '2027-02-13T23:59+13:00')).toBe('Sun 09:15 AM')
    expect(text('2027-02-14T09:15+13:00', '2027-02-14T00:00+13:00')).toBe('09:15 AM')
  })

  it('adds the date from 7 calendar days away, not 7 times 24 hours', () => {
    inZone('Pacific/Auckland')
    expect(text('2027-02-19T23:59+13:00', '2027-02-13T00:01+13:00')).toBe('Fri 11:59 PM')
    expect(text('2027-02-20T00:01+13:00', '2027-02-13T23:59+13:00')).toBe('Sat, Feb 20 12:01 AM')
  })

  it('counts calendar days across daylight-saving changes', () => {
    inZone('Pacific/Auckland')
    // Sunday 4 April 2027 lasts 25 hours: 24 hours later is still today.
    expect(text('2027-04-04T23:30+12:00', '2027-04-04T00:30+13:00')).toBe('11:30 PM')
    // Sunday 26 September 2027 lasts 23 hours.
    expect(text('2027-09-27T00:10+13:00', '2027-09-26T00:30+12:00')).toBe('Mon 12:10 AM')
    expect(text('2027-10-01T23:30+13:00', '2027-09-25T00:30+12:00')).toBe('Fri 11:30 PM')
    expect(text('2027-10-02T00:30+13:00', '2027-09-25T23:30+12:00')).toBe('Sat, Oct 2 12:30 AM')
  })
})

describe('a viewer in another time zone than the server', () => {
  const now = '2027-02-13T07:20Z', reset = '2027-02-13T20:15Z'
  it('the viewer\'s own date decides, for one same moment', () => {
    inZone('Pacific/Auckland')
    expect(text(reset, now)).toBe('Sun 09:15 AM')
    inZone('UTC')
    expect(text(reset, now)).toBe('08:15 PM')
  })

  const east = 'Pacific/Auckland', ny = 'America/New_York'
  it('uses the viewer’s midnight for future and past resets on a UTC server', () => {
    inZone('UTC')
    const beforeAuckland = '2027-02-13T10:59Z', midnightAuckland = '2027-02-13T11:00Z'
    expect(server(midnightAuckland, beforeAuckland, east)).toBe('Sun 12:00 AM')
    expect(server(beforeAuckland, midnightAuckland, east)).toBe('Sat 11:59 PM')
    expect(server(midnightAuckland, beforeAuckland, ny)).toBe('06:00 AM')
    const beforeNY = '2027-02-13T04:59Z', midnightNY = '2027-02-13T05:00Z'
    expect(server(midnightNY, beforeNY, ny)).toBe('Sat 12:00 AM')
    expect(server(beforeNY, midnightNY, ny)).toBe('Fri 11:59 PM')
    expect(server(midnightNY, beforeNY, east)).toBe('06:00 PM')
  })

  it.each([
    [east, '2027-04-04T00:30+13:00', '2027-04-04T23:30+12:00', '11:30 PM'],
    [east, '2027-09-26T00:30+12:00', '2027-09-27T00:10+13:00', 'Mon 12:10 AM'],
    [ny, '2027-03-14T00:30-05:00', '2027-03-15T00:10-04:00', 'Mon 12:10 AM'],
    [ny, '2027-11-07T00:30-04:00', '2027-11-07T23:30-05:00', '11:30 PM'],
    [east, '2027-09-25T23:30+12:00', '2027-10-02T00:30+13:00', 'Sat Oct 2 12:30 AM'],
    [ny, '2027-11-06T00:10-04:00', '2027-11-12T23:59-05:00', 'Fri 11:59 PM'],
  ])('counts local dates across daylight saving in %s from %s', (tz, from, at, expected) => {
    inZone('UTC')
    expect(server(at, from, tz)).toBe(expected)
  })

  it('accepts a trimmed zone and rejects malformed device values', () => {
    expect(validTimeZone(`  ${east} `)).toBe(east)
    for (const raw of [null, 3, '', '   ', 'X'.repeat(65), 'Not/AZone']) expect(validTimeZone(raw)).toBeUndefined()
  })

  it.each([undefined, 'Not/AZone'])('labels UTC before a zone is known (%s), even on a non-UTC server', (tz) => {
    inZone(east)
    expect(server(reset, now, tz)).toBe('Sat 20:15 UTC')
    expect(server('2027-02-18T20:15Z', now, tz)).toBe('Thu 20:15 UTC')
    expect(server('2027-02-19T20:15Z', now, tz)).toBe('Fri 19 Feb 20:15 UTC')
  })

  const verdict = { go: false, reason: 'limited', until: Date.parse(reset) } as const
  const state = { program: 'codex', account: null, quota: null, policy: DEFAULT_PACE, verdict, today: null }
  const at = Date.parse(now)
  it.each([
    { tz: east, expected: 'Sun 09:15 AM' },
    { tz: ny, expected: '03:15 PM' },
    { tz: undefined, expected: 'Sat 20:15 UTC' },
  ])('formats quota and pace messages for $tz and retains the moment for the browser', ({ tz, expected }) => {
    inZone('UTC')
    const wait = `the account hit its limit until ${expected}`
    expect(paceWait(verdict, at, tz).replace(/\s/g, ' ')).toBe(wait)
    expect(paceRefusal(verdict, at, tz)?.replace(/\s/g, ' ')).toBe(`Paced: ${wait} (automatic work waits; the user's own starts never do)`)
    expect(quotaOut('codex', verdict.until, at, tz).replace(/\s/g, ' ')).toBe(`Codex out of quota until ${expected}`)
    const gauge = paceGauge(state, at, tz)
    expect(gauge.wait?.replace(/\s/g, ' ')).toBe(wait)
    expect(gauge.waitVerdict).toEqual(verdict)
  })

  it('shows a New York-written hold in each viewer’s zone without rewriting history', () => {
    const now = Date.parse('2027-02-13T08:30Z'), reset = Date.parse('2027-02-13T20:15Z')
    const verdict = { go: false, reason: 'limited', until: reset } as const
    const held = paceRefusal(verdict, now, ny)!
    const task: Task = {
      id: 'WEB-1', project: 'WEB', title: 'Fix', description: '', type: 'simple', state: 'todo', createdAt: now,
      held, heldParts: paceRefusalParts(verdict), log: [{ at: now, by: 'engine', text: held }],
    }
    const card = cardOf(task, [], [], now)
    const status = cardStatus(card)!
    const view = (tz: string) => statusText(status, String, false, at => resetTime(at, now, 'en', tz)).replace(/\s/g, ' ')
    expect(view(ny)).toContain('until 03:15 PM')
    expect(view(east)).toContain('until Sun 09:15 AM')
    expect(statusText(status, String)).toBe(held)
    expect(card.log[0]?.text).toBe(held)
  })

  it('lets the browser select its own locale and zone instead of the server fallback', () => {
    inZone(ny)
    expect(paceWait(verdict, at, { locale: 'en-GB' })).toBe('the account hit its limit until 15:15')
    expect(paceWait(verdict, at, { locale: 'en-GB', timeZone: east })).toBe('the account hit its limit until Sun 09:15')
  })
})
