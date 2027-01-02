// Remote delivery of the optional performance tracking: one small sender of our
// own, OpenTelemetry's OTLP over HTTP as JSON, which Sentry takes on the DSN's
// own host and any collector takes too. Keys and addresses are never logged nor
// put in an error's text.
import crypto from 'node:crypto'
import { HerdrError } from './herdr'
import { tailnetName } from './hosts'
import { isLoopbackIp, isTailnetIp } from './network'
import type { PerfChange, PerfEvent } from '../../shared/perf'

export interface Sentry { base: string, project: string, key: string }
export interface Other { url: string, header?: string, key?: string }
export interface Build { version: string, patches: number | null }

const ACK_BYTES = 64 * 1024
const HEADER_RE = /^(authorization|api-key|x-[a-z0-9-]{1,60})$/i

// A key may cross plain HTTP only where nobody else can read it.
function safeUrl(raw: unknown, what: string): URL {
  let u: URL
  try { u = new URL(typeof raw === 'string' ? raw.trim() : '') }
  catch { throw new HerdrError('bad_address', `This is not a valid ${what}`) }
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const near = host === 'localhost' || isLoopbackIp(host) || isTailnetIp(host) || tailnetName(host)
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && near)) {
    throw new HerdrError('bad_address', `The ${what} must start with https:// (http:// only for this machine or your tailnet)`)
  }
  return u
}

export function parseDsn(raw: unknown): Sentry {
  const u = safeUrl(raw, 'Sentry DSN')
  const m = /^(.*)\/(\d{1,20})\/?$/.exec(u.pathname)
  if (!/^[a-z0-9]{8,64}$/i.test(u.username) || !m || u.search || u.hash) {
    throw new HerdrError('bad_address', 'This is not a valid Sentry DSN: it looks like https://<key>@<host>/<project number>')
  }
  // An old DSN's secret half (user:password) is not needed, so not kept.
  return { base: `${u.origin}${m[1]}`, project: m[2]!, key: u.username }
}

export function parseEndpoint(c: Pick<PerfChange, 'endpoint' | 'key' | 'header'>): Other {
  const u = safeUrl(c.endpoint, 'endpoint')
  if (u.username || u.password || u.search || u.hash) {
    throw new HerdrError('bad_address', 'The endpoint cannot hold a user name, a password, ? or #: put the key in its own field')
  }
  const at = u.pathname.replace(/\/+$/, '')
  const url = `${u.origin}${at.endsWith('/v1/traces') ? at : `${at}/v1/traces`}`
  const key = typeof c.key === 'string' ? c.key.trim() : ''
  const header = (typeof c.header === 'string' ? c.header.trim() : '') || 'Authorization'
  if (!HEADER_RE.test(header)) throw new HerdrError('bad_header', 'The header name must be Authorization, api-key or start with x-')
  if (!key) return { url }
  if (!/^[\x20-\x7E]{1,2000}$/.test(key)) throw new HerdrError('bad_key', 'The key has characters a header cannot carry')
  return { url, header, key }
}

const str = (key: string, v: string) => ({ key, value: { stringValue: v } })
const int = (key: string, v: number) => ({ key, value: { intValue: String(v) } })

/** One span per event. Only the cleaned event's own fields: no host, process or SDK attributes. */
export function toOtlp(events: PerfEvent[], build: Build) {
  const spans = events.map((e) => {
    const ms = 'ms' in e ? e.ms : 0
    const attributes: ({ key: string, value: object })[] = [str('wherdr.kind', e.kind)]
    if ('device' in e && e.device) attributes.push(str('wherdr.device', e.device))
    if (e.kind === 'request' || e.kind === 'page_request') attributes.push(str('http.route', e.route), str('http.request.method', e.method), int('http.response.status_code', e.status))
    if (e.kind === 'request') attributes.push(int('http.response.size', e.bytes))
    if (e.kind === 'page_request') attributes.push(int('wherdr.server_ms', e.server_ms), int('wherdr.network_ms', e.network_ms))
    if (e.kind === 'process') attributes.push(int('wherdr.rss_mb', e.rss_mb), int('wherdr.heap_mb', e.heap_mb), { key: 'wherdr.cpu_pct', value: { doubleValue: e.cpu_pct } })
    if (e.kind === 'error') attributes.push(str('error.type', e.type), ...(e.where ? [str('wherdr.where', e.where)] : []))
    const failed = e.kind === 'error' || (e.kind === 'request' && e.status >= 500)
    // A measure is taken at its end.
    return {
      traceId: crypto.randomBytes(16).toString('hex'),
      spanId: crypto.randomBytes(8).toString('hex'),
      name: e.kind === 'request' ? `${e.method} ${e.route}` : e.kind === 'page_request' ? `page ${e.method} ${e.route}` : e.kind,
      kind: e.kind === 'request' ? 2 : e.kind === 'page_request' ? 3 : 1,
      startTimeUnixNano: `${e.at - ms}000000`,
      endTimeUnixNano: `${e.at}000000`,
      attributes,
      status: failed ? { code: 2 } : {},
    }
  })
  return {
    resourceSpans: [{
      resource: { attributes: [str('service.name', 'wherdr'), str('service.version', build.version), ...(build.patches === null ? [] : [int('wherdr.patches', build.patches)])] },
      scopeSpans: [{ scope: { name: 'wherdr' }, spans }],
    }],
  }
}

export class Refused extends Error {
  constructor(message: string, readonly retry: boolean) { super(message) }
}

// How many spans the destination says it did not keep (OTLP's partialSuccess): it answers 200 all
// the same. An answer too long to read confirms none; a cut one or not JSON says nothing, so the 200 stands.
async function rejectedSpans(r: Response, sent: number): Promise<number> {
  const reader = r.body?.getReader()
  if (!reader) return 0
  try {
    const parts: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > ACK_BYTES) return sent
      parts.push(value)
    }
    const n = Number(JSON.parse(Buffer.concat(parts).toString('utf8'))?.partialSuccess?.rejectedSpans)
    return n > 0 ? Math.min(Math.ceil(n), sent) : 0
  } catch { return 0 } finally { void reader.cancel().catch(() => {}) }
}

function authHeader(to: Other): Record<string, string> {
  if (!to.key) return {}
  const bare = to.header!.toLowerCase() === 'authorization' && !/^(bearer|basic) /i.test(to.key)
  return { [to.header!]: bare ? `Bearer ${to.key}` : to.key }
}

/** Sends `body`, the OTLP text of `count` events, to Sentry or another endpoint (`to.dest`);
 *  returns how many were not accepted, or throws `Refused`. */
export async function sendPerf(to: { sentry?: Sentry, other?: Other, dest: string }, body: string, count: number, signal: AbortSignal, timeoutMs: number, request: typeof fetch): Promise<number> {
  const target = to.dest === 'sentry'
    ? { url: `${to.sentry!.base}/api/${to.sentry!.project}/integration/otlp/v1/traces`, headers: { 'x-sentry-auth': `sentry sentry_key=${to.sentry!.key}` } }
    : { url: to.other!.url, headers: authHeader(to.other!) }
  const timeout = AbortSignal.timeout(timeoutMs)
  let r: Response
  try {
    r = await request(target.url, {
      method: 'POST', body, redirect: 'manual', signal: AbortSignal.any([signal, timeout]),
      headers: { ...target.headers, 'content-type': 'application/json', 'user-agent': 'wherdr' },
    })
  } catch {
    // Never the error's own text: it can name the address.
    throw new Refused(timeout.aborted ? 'The destination did not answer in time' : 'The destination cannot be reached', true)
  }
  if (r.ok) return rejectedSpans(r, count)
  void r.body?.cancel().catch(() => {})
  if (r.status >= 300 && r.status < 400) throw new Refused('The destination answered with a redirect, which wherdr does not follow', false)
  if (r.status === 401 || r.status === 403) throw new Refused('The destination refused the key', false)
  throw new Refused(`The destination answered with an error (HTTP ${r.status})`, r.status === 429 || r.status >= 500)
}
