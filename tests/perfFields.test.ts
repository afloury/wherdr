import { expect, it } from 'vitest'
import { cleanEvent, errorFacts } from '../shared/perf'

const rules = { route: (r: string) => r === '/api/chat', file: (f: string) => f === 'server/chunks/api.mjs' }

it('rebuilds request facts without arbitrary fields, addresses or values', () => {
  const raw = { kind: 'request', ms: 17, bytes: 42, route: '/api/chat?pane=marker', method: 'marker', status: 200, message: 'marker', headers: { cookie: 'marker' } }
  expect(cleanEvent(raw, rules, 500)).toEqual({ kind: 'request', at: 500, bytes: 42, ms: 17, route: 'other', method: 'other', status: 200 })
  expect(cleanEvent({ ...raw, ms: '17' }, rules)).toBeNull()
  expect(cleanEvent({ kind: 'page_request', device: 'phone', server_ms: 3, network_ms: 6, ms: 'marker', route: '/api/chat', method: 'GET', status: 304 }, rules, 500))
    .toEqual({ kind: 'page_request', at: 500, device: 'phone', server_ms: 3, network_ms: 6, ms: 9, route: '/api/chat', method: 'GET', status: 304 })
})

it('keeps only known error names and locations in this build, not frames in the message', () => {
  const message = 'marker\n    at fake (/build/chunks/api.mjs:9:9)'
  const stack = `TypeError: ${message}\n    at run (/build/chunks/api.mjs:2:4)`
  const facts = errorFacts({ name: 'TypeError', message, stack }, file => file.replace('/build/', 'server/'))
  expect(cleanEvent({ kind: 'error', ...facts, message }, rules, 500)).toEqual({ kind: 'error', at: 500, type: 'TypeError', where: 'server/chunks/api.mjs:2:4' })
  for (const where of ['app/bundle.js?marker:1:2', 'server/../marker.js:1:2', 'server/marker.mjs:1:2']) {
    expect(cleanEvent({ kind: 'error', type: 'marker', where }, rules, 500)).toEqual({ kind: 'error', at: 500, type: 'Error' })
  }
})
