import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { coreRouteAllowed } from '../shared/coreRoutes'
import { NOTIFICATION_EVENTS } from '../shared/notificationRules'

const sendNotification = vi.fn()
vi.mock('web-push', () => ({ default: {
  generateVAPIDKeys: () => ({ publicKey: 'pub', privateKey: 'priv' }), setVapidDetails: () => {},
  sendNotification: (...args: unknown[]) => sendNotification(...args),
} }))

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wherdr-example-'))
let push: typeof import('../server/utils/push')
let example: (event: unknown, body: unknown) => Promise<{ sent: number, devices: number }>
let now = Date.now()

beforeAll(async () => {
  vi.stubEnv('DATA_DIR', dir)
  vi.stubEnv('APP_URL', 'https://wherdr.example/')
  vi.stubGlobal('defineApi', (handler: unknown) => handler)
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  vi.resetModules()
  push = await import('../server/utils/push')
  push.initVapid()
  example = (await import('../server/api/push/example.post')).default as never
})
afterAll(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }) })

const settings = (s: Record<string, string>) => fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ v: 1, settings: s }))
const sub = (name: string) => ({ endpoint: `https://push.example/${name}`, keys: { p256dh: 'k', auth: 'a' }, lang: 'en' as const, addedAt: '2026-01-01T00:00:00.000Z' })
const got = () => sendNotification.mock.calls.map(([, message]) => JSON.parse(message))
beforeEach(async () => {
  now += 60_000
  sendNotification.mockReset().mockResolvedValue(undefined)
  settings({})
  await push.writeSubs([sub('desktop'), { ...sub('phone'), quiet: { until: null } }])
})

it('sends each type\'s example to every device, with the types off and Do not disturb on', async () => {
  expect(coreRouteAllowed('/api/push/example', 'POST')).toBe(true)
  settings({ notificationRules: JSON.stringify({ version: 3, default: { level: 'none', custom: [], events: [] }, exceptions: [] }) })
  await push.writeGlobalQuiet({ until: null })
  for (const type of NOTIFICATION_EVENTS) expect(await example(null, { type })).toEqual({ sent: 2, devices: 2 })
  await push.writeGlobalQuiet(null)
  const sent = got()
  expect(sent).toHaveLength(12)
  expect(sent[0]).toEqual({ title: 'DEMO-43: Which port should it use?', body: 'Example: Update the demo dashboard', tag: 'example-ask', url: '/#/settings?section=notifications' })
  expect(new Set(sent.map(m => m.tag)).size).toBe(6)
  expect(sent.every(m => m.body.startsWith('Example: ') && !('badge' in m) && !('about' in m))).toBe(true)
})

it('keeps the generic text under Private notifications, still marked as an example', async () => {
  settings({ privateNotifications: '1' })
  await example(null, { type: 'review' })
  expect(got()[0]).toEqual({ title: 'wherdr', body: 'Example: An agent needs you', tag: 'example-review', url: '/#/settings?section=notifications' })
})

it('refuses an unknown type, and the same one again while it is sent or within 30 s', async () => {
  for (const body of [null, {}, { type: '__proto__' }, { type: ['ask'] }]) await expect(example(null, body)).rejects.toMatchObject({ code: 'bad_input' })
  const first = example(null, { type: 'ask' })
  await expect(example(null, { type: 'ask' })).rejects.toMatchObject({ code: 'rate_limited' })
  await first
  now += 29_000
  await expect(example(null, { type: 'ask' })).rejects.toMatchObject({ code: 'rate_limited' })
  expect(await example(null, { type: 'stuck' })).toEqual({ sent: 2, devices: 2 })
  now += 1000
  expect(await example(null, { type: 'ask' })).toEqual({ sent: 2, devices: 2 })
})

it('tells a device that failed from no device at all', async () => {
  sendNotification.mockRejectedValueOnce(Object.assign(new Error('rejected'), { statusCode: 403 }))
  expect(await example(null, { type: 'finished' })).toEqual({ sent: 1, devices: 2 })
  await push.writeSubs([])
  expect(await example(null, { type: 'scheduled' })).toEqual({ sent: 0, devices: 0 })
})
