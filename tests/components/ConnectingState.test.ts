import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import ConnectingTag from '~/components/ConnectingTag.vue'
import OfflineNote from '~/components/OfflineNote.vue'
import { connecting, herdrState, leaveEvents, linkShown, liveNow, locked, netDown, noteNoNetwork, offlineView, recoverEvents, showLock, start } from '~/composables/useHerdr'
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

  it('a timer overdue after a freeze starts the wait anew instead of saying offline', async () => {
    last().close()
    // Frozen with no event at all: the clock moved, the timer fires late.
    vi.setSystemTime(Date.now() + 60_000)
    await wait(2500)
    expect(offline()).toEqual(CONNECTING)
    last().live()
    expect(offline()).toEqual(LIVE)
  })

  it('a healthy socket is kept: live again as soon as it answers', async () => {
    const ws = last()
    hide()
    await wait(60_000)
    comeBack()
    expect(liveNow.value).toBe(false)
    expect(ws.sent.filter(d => d.includes('ping'))).toHaveLength(1)
    ws.push({ type: 'pong' })
    expect(offline()).toEqual(LIVE)
    expect(sockets).toHaveLength(1)
  })

  it('no network: offline at once, connecting when it is back', async () => {
    onLine = false
    noteNoNetwork()
    expect(offline()).toEqual(OFFLINE)
    hide()
    comeBack()
    expect(offline()).toEqual(OFFLINE)
    onLine = true
    await wait(2000)
    void recoverEvents()
    expect(offline()).toEqual(CONNECTING)
  })

  it('the network back at once starts a new wait, on a silent open socket too', async () => {
    onLine = false
    noteNoNetwork()
    await wait(700)
    expect(offline()).toEqual(OFFLINE)
    onLine = true
    void recoverEvents()
    expect(offline()).toEqual(CONNECTING)
    await wait(1700)
    expect(sockets).toHaveLength(2)
    last().live()
    expect(offline()).toEqual(LIVE)
  })

  it.each([['focus', async () => { await wait(1500); void recoverEvents() }], ['return to the foreground', async () => { hide(); await wait(1500); comeBack() }]])('a %s while still offline does not lose the network\'s return', async (_, meanwhile) => {
    onLine = false
    noteNoNetwork()
    await meanwhile()
    expect(offline()).toEqual(OFFLINE)
    await wait(100)
    onLine = true
    void recoverEvents()
    expect(offline()).toEqual(CONNECTING)
  })

  it('an open socket delivering what waited since before the return is not live until it answers', async () => {
    const ws = last()
    hide()
    await wait(60_000)
    comeBack()
    ws.push(state({ title: 'Old' }))
    expect(offline()).toEqual(CONNECTING)
    ws.push({ type: 'pong' })
    expect(offline()).toEqual(LIVE)
  })

  it('a server restart announced before the return keeps its longer hold', async () => {
    last().push({ type: 'restarting' })
    last().close()
    expect(offline()).toEqual(LIVE)
    hide()
    comeBack()
    await wait(10_000)
    expect(netDown.value).toBe(false)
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

describe('cold start', () => {
  beforeEach(() => { saved.home = { at: Date.now() - 60_000, state: state() } })

  it.each([[200, false], [800, true]])('live after %i ms: "Connecting…" shown=%s', async (ms, shown) => {
    const w = await mountSuspended(ConnectingTag)
    await start({ resume: true })
    expect(offline()).toEqual(CONNECTING)
    expect(herdrState.value.panes).toHaveLength(1)
    await wait(ms)
    expect(w.find('[data-testid="connecting"]').exists()).toBe(shown)
    last().live()
    await wait(400)
    expect(w.find('[data-testid="connecting"]').exists()).toBe(false)
    expect(offline()).toEqual(LIVE)
    w.unmount()
  })

  it('the server\'s empty startup frame is not the live state', async () => {
    await start({ resume: true })
    last().live({ ok: false, ready: false, error: 'starting…', workspaces: [], panes: [] })
    last().push({ type: 'pong' })
    expect(offline()).toEqual(CONNECTING)
    expect(herdrState.value.panes).toHaveLength(1)
    last().push(state())
    expect(offline()).toEqual(LIVE)
  })

  it('unreachable: offline after the wait, with the state kept on this device', async () => {
    status = () => Promise.reject(new TypeError('Failed to fetch'))
    await start({ resume: true })
    await wait(4900)
    expect(offline()).toEqual(CONNECTING)
    await wait(200)
    expect(offline()).toEqual(OFFLINE)
    expect(herdrState.value.panes).toHaveLength(1)
  })

  it.each([['open but silent', 1], ['still connecting', 0]])('Retry replaces a socket %s, at once and once', async (_, readyState) => {
    await start({ resume: true })
    const stuck = last()
    if (readyState) { stuck.readyState = 1; stuck.onopen?.() }
    await wait(5100)
    expect(offline()).toEqual(OFFLINE)
    const w = await mountSuspended(OfflineNote)
    const before = sockets.length
    await w.find('.offline-retry').trigger('click')
    expect(offline()).toEqual(CONNECTING)
    expect([sockets.length - before, stuck.readyState]).toEqual([1, 3])
    last().live()
    expect(offline()).toEqual(LIVE)
    w.unmount()
  })

  it('Retry without any network stays offline', async () => {
    await start({ resume: true })
    onLine = false
    noteNoNetwork()
    const w = await mountSuspended(OfflineNote)
    await w.find('.offline-retry').trigger('click')
    expect(offline()).toEqual(OFFLINE)
    w.unmount()
  })

  it('past the offline lease and unreachable: locked, nothing shown', async () => {
    setOfflineAccess({ enabled: true, expiresAt: Date.now() - 1 })
    status = () => Promise.reject(new TypeError('Failed to fetch'))
    await start({ resume: true })
    expect(locked.value).toBe(true)
    expect(herdrState.value.panes).toEqual([])
  })
})
