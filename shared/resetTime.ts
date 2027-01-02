// A hold can mention several machines. Keep the reset instants separate from
// the surrounding text so each device can display them on its own calendar.
export type ResetParts = readonly (string | number)[]

export function formatResetParts(parts: ResetParts, reset: (at: number) => string): string {
  let text = ''
  for (const part of parts) text += typeof part === 'number' ? reset(part) : part
  return text
}

export function validTimeZone(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return
  const zone = raw.trim()
  if (!zone || zone.length > 64) return
  try { return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone }
  catch { return undefined }
}

// Compare calendar dates rather than elapsed hours: a day can last 23 or 25 hours.
function calendarDay(at: number, calendar?: Intl.DateTimeFormat) {
  const d = new Date(at)
  if (!calendar) return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())
  const parts = calendar.formatToParts(d)
  const part = (type: string) => Number(parts.find(p => p.type === type)!.value)
  return Date.UTC(part('year'), part('month') - 1, part('day'))
}

function format(at: number, now: number, locale: string, timeZone?: string, fallback = false) {
  const calendar = timeZone ? new Intl.DateTimeFormat('en-US', { timeZone }) : undefined
  const days = Math.abs(calendarDay(at, calendar) - calendarDay(now, calendar)) / 86_400_000
  const d = new Date(at)
  const time = d.toLocaleTimeString(locale, { timeZone, hour: '2-digit', minute: '2-digit' })
  if (!days && !fallback) return time
  // With no viewer zone yet, UTC can be a calendar day off.
  const date = days >= (fallback ? 6 : 7) ? { month: 'short', day: 'numeric' } as const : {}
  return `${d.toLocaleDateString(locale, { timeZone, weekday: 'short', ...date })} ${time}`
}

export function resetTime(at: number, now: number, locale: string, timeZone?: string): string {
  return format(at, now, locale, validTimeZone(timeZone))
}

export function serverResetTime(at: number, now: number, timeZone?: string): string {
  const zone = validTimeZone(timeZone)
  return zone ? format(at, now, 'en', zone) : `${format(at, now, 'en-GB', 'UTC', true)} UTC`
}
