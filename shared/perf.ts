// One destination per install. A new id invalidates outstanding reports on every change.
export const PERF_DESTS = ['off', 'local', 'sentry', 'other'] as const
export type PerfDest = typeof PERF_DESTS[number]
export interface PerfChoice { id: string, age: number }
export interface PerfChange { dest: PerfDest, dsn?: string, endpoint?: string, key?: string, header?: string }
export interface PerfTest { ok: boolean, error?: string, sent: string }
export interface PerfStatus {
  dest: PerfDest
  choice: PerfChoice | null
  logDir: string
  logDays: number
  logMb: number
  sentry: { host: string, project: string, last4: string } | null
  other: { origin: string, header?: string, last4?: string } | null
  last: { at: number, ok: boolean, error?: string } | null
  waiting: number
  dropped: number
  example: { local: string, remote: string }
}

export type PerfDevice = 'phone' | 'desktop'
interface RequestFacts { route: string, method: string, status: number, ms: number }
export type PerfEvent = { at: number } & (
  | { kind: 'page_load' | 'conversation_open' | 'reply_shown' | 'reply_confirmed' | 'reconnect', ms: number, device: PerfDevice }
  | (RequestFacts & { kind: 'page_request', server_ms: number, network_ms: number, device: PerfDevice })
  | (RequestFacts & { kind: 'request', bytes: number })
  | { kind: 'process', rss_mb: number, heap_mb: number, cpu_pct: number }
  | { kind: 'stall', ms: number }
  | { kind: 'error', type: string, where?: string, device?: PerfDevice }
  | { kind: 'test' }
)
export type PerfKind = PerfEvent['kind']
export const PAGE_BATCH = 50
export const PAGE_KINDS: ReadonlySet<unknown> = new Set<PerfKind>(['page_load', 'conversation_open', 'reply_shown', 'reply_confirmed', 'reconnect', 'page_request', 'error'])
export interface PerfRules { route(pattern: string): boolean, file(name: string): boolean }
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
const errors = new Set(['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'EvalError', 'AggregateError',
  'AbortError', 'TimeoutError', 'NetworkError', 'NotAllowedError', 'NotFoundError', 'NotSupportedError', 'InvalidStateError',
  'QuotaExceededError', 'SecurityError', 'DataCloneError', 'ApiError', 'HerdrError', 'H3Error', 'FetchError', 'ChunkLoadError', 'SendTimeout'])
const errorType = (value: unknown) => typeof value === 'string' && errors.has(value) ? value : 'Error'
const location = /^((?:app|server)\/(?:[\w.[\]-]+\/)*[\w.[\]-]+\.m?js):\d{1,7}:\d{1,7}$/

function measure(value: unknown, max: number, scale = 1) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.round(Math.min(value, max) * scale) / scale
}

// Rebuild every record, including the server's own. Never pass through an input object.
export function cleanEvent(raw: unknown, rules: PerfRules, now = Date.now()): PerfEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const e = raw as Record<string, unknown>
  const at = typeof e.at === 'number' && e.at <= now && e.at > now - 86_400_000 ? Math.round(e.at) : now
  const device = e.device === 'phone' || e.device === 'desktop' ? e.device : null
  const kind = e.kind
  switch (kind) {
    case 'page_load': case 'conversation_open': case 'reply_shown': case 'reply_confirmed': case 'reconnect': {
      const ms = measure(e.ms, 600_000)
      return device && ms !== null ? { kind, at, device, ms } : null
    }
    case 'request': case 'page_request': {
      const route = typeof e.route === 'string' && rules.route(e.route) ? e.route : 'other'
      const method = typeof e.method === 'string' && methods.has(e.method) ? e.method : 'other'
      const status = typeof e.status === 'number' && Number.isInteger(e.status) && e.status >= 100 && e.status <= 599 ? e.status : 0
      if (kind === 'request') {
        const ms = measure(e.ms, 3_600_000), bytes = measure(e.bytes, 1e12)
        return ms === null || bytes === null ? null : { kind, at, method, route, status, ms, bytes }
      }
      const server_ms = measure(e.server_ms, 600_000), network_ms = measure(e.network_ms, 600_000)
      return !device || server_ms === null || network_ms === null ? null
        : { kind, at, method, route, status, device, server_ms, network_ms, ms: server_ms + network_ms }
    }
    case 'stall': {
      const ms = measure(e.ms, 3_600_000)
      return ms === null ? null : { kind, at, ms }
    }
    case 'process': {
      const rss_mb = measure(e.rss_mb, 1e7), heap_mb = measure(e.heap_mb, 1e7), cpu_pct = measure(e.cpu_pct, 1e5, 10)
      return rss_mb === null || heap_mb === null || cpu_pct === null ? null : { kind, at, rss_mb, heap_mb, cpu_pct }
    }
    case 'error': {
      const match = typeof e.where === 'string' && e.where.length <= 180 && location.exec(e.where)
      const where = match && !match[1]!.split('/').includes('..') && rules.file(match[1]!) && match[0]
      return { kind, at, type: errorType(e.type), ...(where ? { where } : {}), ...(device ? { device } : {}) }
    }
    case 'test': return { kind, at }
    default: return null
  }
}

// Only stack frames in the build, never the message (which can itself contain a location).
export function errorFacts(error: unknown, place: (file: string) => string | null): { type: string, where?: string } {
  let type = 'Error'
  try {
    if (!(error && typeof error === 'object')) return { type }
    const e = error as Record<string, unknown>
    type = errorType(e.name)
    if (typeof e.stack !== 'string') return { type }
    const message = typeof e.message === 'string' ? e.message : ''
    const start = message ? e.stack.indexOf(message) : -1
    const stack = e.stack.slice(start < 0 ? 0 : start + message.length).slice(0, 20_000)
    for (const frame of stack.matchAll(/(?:^|[\s(@])((?:file:|https?:)?\/[^\s()]+):(\d{1,7}):(\d{1,7})\)?$/gm)) {
      const file = place(frame[1]!)
      if (file) return { type, where: `${file}:${frame[2]}:${frame[3]}` }
    }
  } catch { /* A throwing getter must not break error handling. */ }
  return { type }
}
