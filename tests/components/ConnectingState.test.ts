import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { connecting, herdrState, leaveEvents, linkShown, locked, netDown, offlineView, recoverEvents, showLock, start } from '~/composables/useHerdr'
import { setOfflineAccess } from '~/utils/offlineAccess'
import type { HerdrState, Pane } from '#shared/types'

// Opening the app, or coming back to it: "Connecting…" over the last known state,
// offline only once it cannot connect in the foreground.
const pane = (over: Partial<Pane> = {}): Pane => ({ id: 'w1:p1', workspace: 'w1', tab: 'w1:t1', tabLabel: null, agent: 'pi', name: null, label: null, status: 'idle', title: null, cwd: '/home/user/demo', agentSession: null, ...over })
const state = (over: Partial<Pane> = {}): HerdrState => ({ ok: true, ready: true, workspaces: [], panes: [pane(over)] })

const saved = vi.hoisted(() => ({ home: null as unknown }))
vi.mock('~/utils/offlineCache', async original => ({
  ...await original<object>(), readHome: async () => saved.home, saveHome: vi.fn(), clearOffline: vi.fn(),
}))

const sockets: FakeSocket[] = []
const last = () => sockets.at(-1)!
class FakeSocket {
  readyState = 0
  sent: string[] = []
  onopen?: () => void
  onmessage?: (e: { data: string }) => void
  onclose?: (() => void) | null
  constructor() { sockets.push(this) }
  send(d: string) { this.sent.push(d) }
  close() { this.readyState = 3; this.onclose?.() }
  push(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) }) }
  live(s = state()) { this.readyState = 1; this.onopen?.(); this.push(s) }
}

let hidden = false
let onLine = true
let status: () => Promise<Response>
const unlocked = () => Promise.resolve(Response.json({ enabled: true, unlocked: true, now: Date.now(), expiresAt: Date.now() + 3600_000 }))
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const hide = () => { hidden = true; leaveEvents() }
// visibilitychange, pageshow, focus, resume
const comeBack = () => { hidden = false; for (let i = 0; i < 4; i++) void recoverEvents() }
const offline = () => [netDown.value, offlineView.value, connecting.value]
const OFFLINE = [true, true, false], CONNECTING = [false, false, true], LIVE = [false, false, false]

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => onLine)
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url.startsWith('/api/auth/status')) return status()
    return Promise.resolve(Response.json({}))
  }))
  showLock()
  locked.value = false
  hidden = false; onLine = true; status = unlocked; saved.home = null
  sockets.length = 0
  setOfflineAccess({ enabled: true, expiresAt: Date.now() + 3600_000 })
})
afterEach(() => {
  showLock()
  locked.value = false
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
const open = async () => { await start({ resume: true }); last().live(); await wait(2000); expect(offline()).toEqual(LIVE) }

describe('back in the foreground', () => {
  beforeEach(open)

  it('hidden longer than the wait, its socket closed: connecting, never offline, one new attempt', async () => {
    hide()
    last().close()
    await wait(60_000)
    expect(netDown.value).toBe(false)
    last().readyState = 3
    const before = sockets.length
    comeBack()
    expect(offline()).toEqual(CONNECTING)
    expect(linkShown.value).toBe(true)
    expect(herdrState.value.panes).toHaveLength(1)
    expect(sockets).toHaveLength(before + 1)
    await wait(4000)
    expect(offline()).toEqual(CONNECTING)
    last().live()
    expect(offline()).toEqual(LIVE)
  })

  it('a socket stuck connecting from before is replaced at once, only once', async () => {
    hide()
    last().close()
    await wait(600)
    const stuck = last()
    expect(stuck.readyState).toBe(0)
    const before = sockets.length
    comeBack()
    expect(stuck.readyState).toBe(3)
    expect(sockets).toHaveLength(before + 1)
  })

  it('an offline bar up before the page was hidden starts a new wait, then says offline again', async () => {
    last().close()
    await wait(3000)
    expect(offline()).toEqual(OFFLINE)
    hide()
    await wait(1000)
    comeBack()
    expect(offline()).toEqual(CONNECTING)
    await wait(4900)
    expect(offline()).toEqual(CONNECTING)
    await wait(200)
    expect(offline()).toEqual(OFFLINE)
  })

  it('a session the server says is locked hides everything', async () => {
    status = () => Promise.resolve(Response.json({ enabled: true, unlocked: false }))
    hide()
    comeBack()
    last().close()
    await flushPromises()
    expect(locked.value).toBe(true)
    expect(herdrState.value.panes).toEqual([])
    expect(connecting.value).toBe(false)
  })
})
