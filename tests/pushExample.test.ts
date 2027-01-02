import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { coreRouteAllowed } from '../shared/coreRoutes'
import { NOTIFICATION_EVENTS } from '../shared/notificationRules'

const sendNotification = vi.fn()
vi.mock('web-push', () => ({ default: {
  generateVAPIDKeys: () => ({ publicKey: 'pub', privateKey: 'priv' }), setVapidDetails: () => {},
  sendNotification: (...args: unknown[]) => sendNotification(...args),
} }))

// The real route behind a real server: its session, origin and error answers included.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wherdr-example-'))
const route = '/api/push/example'
const passkey = { id: 'k1', publicKey: 'key', counter: 0, transports: [], name: 'Phone', createdAt: '2026-01-01T00:00:00.000Z' }
let push: typeof import('../server/utils/push')
let auth: import('../server/utils/auth').Auth
let server: http.Server
let base = ''
let now = Date.now()

beforeAll(async () => {
  vi.stubEnv('DATA_DIR', dir)
  vi.stubEnv('APP_URL', 'https://wherdr.example/')
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  vi.resetModules()
  auth = (await import('../server/utils/http')).auth
  push = await import('../server/utils/push')
  push.initVapid()
  const { default: handler } = await import('../server/api/push/example.post')
  server = http.createServer(toNodeListener(createApp().use(createRouter().post(route, handler))))
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await new Promise(done => server.close(done))
  vi.unstubAllEnvs(); vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true })
})

const settings = (s: Record<string, string>) => fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ v: 1, settings: s }))
const sub = (name: string) => ({ endpoint: `https://push.example/${name}`, keys: { p256dh: 'k', auth: 'a' }, lang: 'en' as const, addedAt: '2026-01-01T00:00:00.000Z' })
const signedIn = () => auth._sessionCookie({ headers: {} }, now, now).split(';')[0]!
const post = async (body: unknown, cookie = signedIn(), origin = base) => {
  const r = await fetch(base + route, { method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return [r.status, await r.json()]
}
const got = () => sendNotification.mock.calls.map(([, message]) => JSON.parse(message))
const sentTo = (sent: number, devices = 2) => [200, { sent, devices }]
beforeEach(async () => {
  now += 60_000
  sendNotification.mockReset().mockResolvedValue(undefined)
  auth._db().credentials = [passkey]
  settings({})
  await push.writeSubs([sub('desktop'), { ...sub('phone'), quiet: { until: null } }])
})

it('needs a signed-in session, also with the app lock off', async () => {
  auth._db().credentials = []
  expect(auth.isUnlocked({ headers: {} })).toBe(true)
  expect(await post({ type: 'ask' }, '')).toMatchObject([401, { code: 'locked' }])
  auth._db().credentials = [passkey]
  expect((await post({ type: 'ask' }, ''))[0]).toBe(401)
  const revoked = signedIn()
  auth.lockAll({ headers: { cookie: revoked } })
  expect((await post({ type: 'ask' }, revoked))[0]).toBe(401)
  expect((await post({ type: 'ask' }, signedIn(), 'https://other.example'))[0]).toBe(403)
  expect(sendNotification).not.toHaveBeenCalled()
})

it.each([
  ['the usual titles', {}, ['1 decision waits for you', '1 decision waits for you', '1 decision waits for you', 'laptop · Claude has finished', 'laptop · Codex has finished', 'laptop · Codex has finished']],
  ['Detailed titles', { detailedNotifications: '1' }, ['DEMO-43: Which port should it use?', 'DEMO-43: Look at the screenshots, then merge', 'DEMO-43: Stopped, continue?', 'Demo conversation: Finished', 'DEMO-43: Worker finished', 'DEMO-43: Automation finished']],
])('sends each type to every device with %s, the types off and Do not disturb on', async (_, mode, titles) => {
  expect(coreRouteAllowed(route, 'POST')).toBe(true)
  settings({ ...mode, notificationRules: JSON.stringify({ version: 3, default: { level: 'none', custom: [], events: [] }, exceptions: [] }) })
  await push.writeGlobalQuiet({ until: null })
  const byType = ['ask', 'review', 'stuck', 'finished', 'task-finished', 'scheduled'] as const
  expect([...byType].sort()).toEqual([...NOTIFICATION_EVENTS].sort())
  for (const type of byType) expect(await post({ type })).toEqual(sentTo(2))
  await push.writeGlobalQuiet(null)
  const sent = got()
  expect(sent.map(m => m.title)).toEqual(titles.flatMap(t => [t, t]))
  expect(sent.map(m => m.tag)).toEqual(byType.flatMap(t => [`example-${t}`, `example-${t}`]))
  for (const m of sent) expect(m).toEqual({ title: m.title, body: expect.stringMatching(/^Example: ./), tag: m.tag, url: '/#/settings?section=notifications' })
})

it('keeps the generic text under Private notifications, still marked as an example', async () => {
  settings({ privateNotifications: '1', detailedNotifications: '1' })
  await post({ type: 'review' })
  expect(got()[0]).toEqual({ title: 'wherdr', body: 'Example: An agent needs you', tag: 'example-review', url: '/#/settings?section=notifications' })
})

it('refuses an unknown type, and the same one again while it is sent or within 30 s', async () => {
  for (const body of [null, {}, { type: '__proto__' }, { type: ['ask'] }]) expect((await post(body))[0]).toBe(400)
  const sending = Promise.withResolvers<void>(), delivery = Promise.withResolvers<void>()
  sendNotification.mockImplementationOnce(() => { sending.resolve(); return delivery.promise })
  const first = post({ type: 'ask' })
  await sending.promise
  now += 60_000
  const during = await post({ type: 'ask' })
  delivery.resolve()
  expect(during).toMatchObject([429, { code: 'rate_limited' }])
  expect(await first).toEqual(sentTo(2))
  now += 29_000
  expect((await post({ type: 'ask' }))[0]).toBe(429)
  expect(await post({ type: 'stuck' })).toEqual(sentTo(2))
  now += 1000
  expect(await post({ type: 'ask' })).toEqual(sentTo(2))
})

it('tells a device that failed from no device at all', async () => {
  sendNotification.mockRejectedValueOnce(Object.assign(new Error('rejected'), { statusCode: 403 }))
  expect(await post({ type: 'finished' })).toEqual(sentTo(1))
  await push.writeSubs([])
  expect(await post({ type: 'scheduled' })).toEqual(sentTo(0, 0))
})
