// Coming back to a conversation left further up than the server's last page: the
// older pages are read up to the message it was left at, and no further; a page that
// fails is asked again at the next read, changed or not; the reader scrolling meanwhile, or another session in the same pane, drops that place.
// (Where the message then sits on screen: tests/e2e/chat-reading-place.spec.ts.)
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import ChatView from '~/components/ChatView.vue'
import { herdrState } from '~/composables/useHerdr'
import { itemKeys } from '~/utils/chatTail'
import { saveReadingPosition } from '~/utils/readingPosition'
import type { ChatItem, Pane } from '#shared/types'

vi.mock('~/utils/offlineCache', () => ({ readChat: vi.fn(async () => null), saveChat: vi.fn(), touchChat: vi.fn() }))

const FILE = '/home/user/acme-shop/session-1.jsonl'
const pane: Pane = { id: 'w1:p1', workspace: 'w1', tab: 'w1:t1', tabLabel: null, agent: 'claude', name: null, label: null, status: 'idle', title: null, cwd: '/home/user/acme-shop', agentSession: 'sess-1' }
const message = (i: number): ChatItem => ({ role: 'user', text: `Message ${i}.`, ts: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() })
// Pages of 10 messages, each starting at its first message's number.
const page = (start: number) => Array.from({ length: 10 }, (_, i) => message(start + i))

let older: number[]
let reads: number
let failing: number // older pages still to fail
let olderGate: Promise<void>
beforeEach(() => {
  older = []
  reads = 0
  failing = 0
  olderGate = Promise.resolve()
  herdrState.value = { ok: true, workspaces: [], panes: [pane] }
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (!path.startsWith('/api/chat?')) return Response.json({})
    const q = new URLSearchParams(path.split('?')[1])
    const before = Number(q.get('before'))
    if (!before) reads++
    if (!before && q.get('since') === 't') return Response.json({ available: true, unchanged: true })
    if (!before) return Response.json({ available: true, file: FILE, token: 't', start: 40, items: page(40) })
    older.push(before)
    await olderGate
    if (failing-- > 0) throw new TypeError('Failed to fetch')
    return Response.json({ available: true, file: FILE, start: before - 10, items: page(before - 10) })
  }))
})
afterEach(() => { vi.unstubAllGlobals(); herdrState.value = { ok: false, workspaces: [], panes: [] } })

// Left at message `i`, well above the end.
function leftAt(i: number, file = FILE) {
  const it = message(i)
  saveReadingPosition(pane.id, file, { scrollTop: 1000, scrollHeight: 5000, clientHeight: 800 }, { key: itemKeys([it])[0]!, ts: it.ts!, top: -20 })
}
async function mount() {
  const w = await mountSuspended(ChatView, { props: { pane, localQueued: [] }, global: { stubs: { UTooltip: { template: '<slot />' } } } })
  await expect.poll(() => w.text()).toContain('Message 49.')
  return w
}

it('reads the older pages up to the message it was left at, and no further', async () => {
  leftAt(25)
  const w = await mount()
  try {
    await expect.poll(() => w.text()).toContain('Message 25.')
    await flushPromises()
    expect(older).toEqual([40, 30])
  } finally { w.unmount() }
})

// The next read of the conversation, which answers that nothing changed.
async function readAgain(w: Awaited<ReturnType<typeof mount>>) {
  const before = reads
  await w.setProps({ pane: { ...pane, preview: `read ${before}` } })
  await expect.poll(() => reads).toBeGreaterThan(before)
  await flushPromises()
}

it('asks a page that failed again at the next read, though nothing changed', async () => {
  leftAt(25)
  failing = 2
  const w = await mount()
  try {
    await expect.poll(() => older).toEqual([40])
    await flushPromises()
    await readAgain(w)
    await expect.poll(() => older).toEqual([40, 40])
    await flushPromises()
    await readAgain(w)
    await expect.poll(() => w.text()).toContain('Message 25.')
    expect(older).toEqual([40, 40, 40, 30])
    await readAgain(w)
    expect(older).toHaveLength(4)
  } finally { w.unmount() }
})

it('never asks for a page twice at once', async () => {
  leftAt(25)
  let release!: () => void
  olderGate = new Promise((resolve) => { release = resolve })
  const w = await mount()
  try {
    await expect.poll(() => older).toEqual([40])
    await readAgain(w)
    expect(older).toEqual([40])
    release()
    await expect.poll(() => w.text()).toContain('Message 25.')
    expect(older).toEqual([40, 30])
  } finally { w.unmount() }
})

it('does not ask again once the reader has scrolled', async () => {
  leftAt(25)
  failing = 1
  const w = await mount()
  try {
    await expect.poll(() => older).toEqual([40])
    await flushPromises()
    await w.find('.chat').trigger('wheel', { deltaY: 40 })
    await readAgain(w)
    expect(older).toEqual([40])
  } finally { w.unmount() }
})

it('stops once the reader scrolls', async () => {
  leftAt(5)
  let release!: () => void
  olderGate = new Promise((resolve) => { release = resolve })
  const w = await mount()
  try {
    await expect.poll(() => older).toEqual([40])
    await w.find('.chat').trigger('wheel', { deltaY: 40 })
    release()
    await expect.poll(() => w.text()).toContain('Message 30.')
    await flushPromises()
    expect(older).toEqual([40])
  } finally { w.unmount() }
})

it('reads nothing older for another session in the same pane', async () => {
  leftAt(25, '/home/user/acme-shop/session-0.jsonl')
  const w = await mount()
  try {
    await flushPromises()
    expect(older).toEqual([])
  } finally { w.unmount() }
})
