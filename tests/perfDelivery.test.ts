// Remote delivery of performance tracking, against local fake receivers; never a real one.
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { Refused, parseDsn, parseEndpoint, sendPerf, toOtlp } from '../server/utils/perfDelivery'
import type { PerfEvent } from '../shared/perf'

// Made-up keys, put together here: nothing shaped like a real one is written down.
const KEY = 'abcdef'.repeat(5) + 'ef'
const SECRET = ['made', 'up', 'value'].join('-')
const MARK = 'zqmarkerzq'
const events: PerfEvent[] = [{ kind: 'request', at: 1_000_000, ms: 12, route: '/api/chat', method: 'GET', status: 200, bytes: 10 }]
const body = JSON.stringify(toOtlp(events, { version: '3.2.4+abc1234', patches: 7 }))

const open: http.Server[] = []
afterEach(async () => {
  for (const s of open.splice(0)) { s.closeAllConnections(); await new Promise(r => s.close(r)) }
})

interface Got { url: string, headers: http.IncomingHttpHeaders, body: string }
async function receiver(answer: (res: http.ServerResponse) => void = res => res.end('{}')) {
  const got: Got[] = []
  const server = http.createServer(async (req, res) => {
    let text = ''
    for await (const c of req) text += c
    got.push({ url: req.url!, headers: req.headers, body: text })
    answer(res)
  })
  open.push(server)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  return { got, host: `127.0.0.1:${(server.address() as AddressInfo).port}` }
}

const other = (host: string, c: { key?: string, header?: string } = { key: SECRET }) => ({ dest: 'other', other: parseEndpoint({ endpoint: `http://${host}`, ...c }) })
const send = (to: Parameters<typeof sendPerf>[0], count = 1, timeoutMs = 5000) => sendPerf(to, body, count, new AbortController().signal, timeoutMs, fetch)
const failure = (to: Parameters<typeof sendPerf>[0], timeoutMs?: number) => send(to, 1, timeoutMs).then(() => null, (e: Refused) => {
  expect(e).toBeInstanceOf(Refused)
  return [e.message, e.retry]
})

describe('addresses', () => {
  it('refuses a bad DSN, endpoint, header or key', () => {
    for (const dsn of ['', 'nonsense', 'https://sentry.example.com/42', `https://${KEY}@sentry.example.com/`, `https://${KEY}@sentry.example.com/abc`, `ftp://${KEY}@sentry.example.com/1`]) expect(() => parseDsn(dsn), dsn).toThrow(/Sentry DSN/)
    expect(() => parseDsn(`http://${KEY}@sentry.example.com/1`)).toThrow('must start with https://')
    expect(() => parseEndpoint({ endpoint: 'http://otlp.example.com' })).toThrow('must start with https://')
    expect(() => parseEndpoint({ endpoint: 'https://user:pw@otlp.example.com' })).toThrow('put the key in its own field')
    expect(() => parseEndpoint({ endpoint: 'https://otlp.example.com', key: 'a\r\nhost: b' })).toThrow('cannot carry')
    expect(() => parseEndpoint({ endpoint: 'https://otlp.example.com', key: 'abc', header: 'Host' })).toThrow('header name')
  })

  it('completes an endpoint and keeps only a DSN\'s public key', () => {
    expect(parseEndpoint({ endpoint: 'http://100.100.1.2:4318' }).url).toBe('http://100.100.1.2:4318/v1/traces')
    expect(parseDsn(`https://${KEY}:${SECRET}@sentry.example.com/sub/7`)).toEqual({ base: 'https://sentry.example.com/sub', project: '7', key: KEY })
  })
})

describe('sending', () => {
  it('posts Sentry OTLP on the DSN\'s own host, and nothing about this machine', async () => {
    const r = await receiver()
    expect(await send({ dest: 'sentry', sentry: parseDsn(`http://${KEY}@${r.host}/42`) })).toBe(0)
    const [hit] = r.got
    expect(hit!.url).toBe('/api/42/integration/otlp/v1/traces')
    expect(hit!.headers['x-sentry-auth']).toBe(`sentry sentry_key=${KEY}`)
    expect(hit!.headers['user-agent']).toBe('wherdr')
    const sent = JSON.parse(hit!.body).resourceSpans[0]
    expect(sent.resource.attributes.map((a: { key: string }) => a.key)).toEqual(['service.name', 'service.version', 'wherdr.patches'])
    expect(sent.scopeSpans[0].spans[0]).toMatchObject({ name: 'GET /api/chat', kind: 2, startTimeUnixNano: '999988000000', endTimeUnixNano: '1000000000000' })
    for (const own of [os.hostname(), os.userInfo().username, KEY]) expect(hit!.body).not.toContain(own)
  })

  it('puts Other\'s key in the header it asks for', async () => {
    const r = await receiver()
    await send(other(r.host))
    await send(other(r.host, { key: SECRET, header: 'x-team' }))
    expect(r.got[0]!.url).toBe('/v1/traces')
    expect(r.got[0]!.headers.authorization).toBe(`Bearer ${SECRET}`)
    expect(r.got[1]!.headers['x-team']).toBe(SECRET)
    expect(r.got[1]!.headers.authorization).toBeUndefined()
  })

  it('never follows a redirect, so the key stays with the address given', async () => {
    const elsewhere = await receiver()
    const r = await receiver((res) => { res.writeHead(307, { location: `http://${elsewhere.host}/` }); res.end() })
    expect(await failure(other(r.host))).toEqual(['The destination answered with a redirect, which wherdr does not follow', false])
    expect(elsewhere.got).toEqual([])
  })

  it('counts what a 200 answer says was rejected, never more than was sent', async () => {
    let ack = ''
    const r = await receiver(res => res.end(ack))
    const partial = (rejectedSpans: unknown) => JSON.stringify({ partialSuccess: { rejectedSpans, errorMessage: MARK } })
    for (const [text, rejected] of [[partial('1'), 1], [partial(99), 3], [partial(0), 0], ['<html>', 0], ['', 0]] as const) {
      ack = text
      expect(await send(other(r.host), 3), text).toBe(rejected)
    }
  })

  it('counts everything as rejected when the answer is too long to read, without sending again', async () => {
    const r = await receiver(res => res.end(MARK.repeat(7000)))
    expect(await send(other(r.host), 3)).toBe(3)
    expect(r.got).toHaveLength(1)
  })

  it('says why a destination refuses, and whether to try again', async () => {
    let status = 401
    const r = await receiver((res) => { res.statusCode = status; res.end(MARK) })
    for (const [code, message, retry] of [[401, 'The destination refused the key', false], [403, 'The destination refused the key', false], [400, 'The destination answered with an error (HTTP 400)', false], [429, 'The destination answered with an error (HTTP 429)', true], [503, 'The destination answered with an error (HTTP 503)', true]] as const) {
      status = code
      expect(await failure(other(r.host))).toEqual([message, retry])
    }
  })

  it('gives up on a slow or absent destination, to try again later', async () => {
    const slow = await receiver(() => { /* never answers */ })
    expect(await failure(other(slow.host), 100)).toEqual(['The destination did not answer in time', true])
    const gone = await receiver()
    const closed = open.pop()!
    await new Promise(r => closed.close(r))
    expect(await failure(other(gone.host))).toEqual(['The destination cannot be reached', true])
  })
})
