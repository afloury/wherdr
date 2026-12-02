// The server types a message the app sent once: a Retry of the same id (its
// answer lost) is answered as sent, a restart keeps the memory, and a new
// message with the same long text or uploads asks first.
import { describe, expect, it, vi } from 'vitest'
vi.hoisted(async () => { const { mkdtempSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); process.env.DATA_DIR = mkdtempSync(`${tmpdir()}/wherdr-delivered-`) })
import { DELIVERED_MAX, DELIVERED_TTL_MS, checkRepeat, createDelivered, repeatChecked, type DeliveredRecord, type DeliveredStore } from '../server/utils/delivered'
import { coreSend, type CoreInputDeps } from '../server/utils/coreInput'
import type { Pane } from '../shared/types'

const T0 = Date.parse('2026-01-01T10:00:00Z')
const memoryStore = () => {
  let saved: DeliveredRecord[] | null = null
  return { load: () => saved, save: (l: DeliveredRecord[]) => { saved = JSON.parse(JSON.stringify(l)) } } satisfies DeliveredStore
}
const LONG = `please review this change and tell me ${'what is wrong with it '.repeat(10)}`

describe('delivered: the server memory of what it typed', () => {
  it('keeps the ids and texts across a restart, until they expire', () => {
    let now = T0
    const store = memoryStore()
    createDelivered(store, () => now).record('m/t1', 'w-a', LONG)
    const again = createDelivered(store, () => now)
    expect(again.has('w-a')).toBe(true)
    expect(again.ids('m/t1')).toEqual(['w-a'])
    expect(again.ids('m/t2')).toEqual([])
    expect(again.sentAt('m/t1', `  ${LONG}\n`)).toBe(T0)
    expect(again.sentAt('m/t2', LONG)).toBeUndefined()
    now = T0 + DELIVERED_TTL_MS
    expect(again.has('w-a')).toBe(false)
    expect(again.sentAt('m/t1', LONG)).toBeUndefined()
  })

  it('stays bounded, the oldest go first', () => {
    const mem = createDelivered(memoryStore(), () => T0)
    for (let i = 0; i <= DELIVERED_MAX; i++) mem.record('m/t1', `w-${i}`, `text ${i}`)
    expect(mem.has('w-0')).toBe(false)
    expect(mem.has(`w-${DELIVERED_MAX}`)).toBe(true)
    // All listed in the state: a device back after many sends drops its oldest record too.
    expect(mem.ids('m/t1')).toHaveLength(DELIVERED_MAX)
  })

  it('refuses a held message whose text was delivered or already waits there', () => {
    const mem = createDelivered(memoryStore(), () => T0)
    mem.record('m/t1', 'w-a', LONG)
    expect(() => checkRepeat(mem, 'm/t1', LONG, undefined)).toThrow(expect.objectContaining({ code: 'already_sent', at: T0 }))
    expect(() => checkRepeat(mem, 'm/t1', LONG, true)).not.toThrow()
    const held = [{ id: 'w-h', text: `${LONG}!`, at: T0 + 5 }]
    expect(() => checkRepeat(mem, 'm/t2', `${LONG}!`, undefined, held)).toThrow(expect.objectContaining({ at: T0 + 5 }))
    expect(() => checkRepeat(mem, 'm/t2', 'yes', undefined, [{ id: 'w-y', text: 'yes', at: T0 }])).not.toThrow()
  })

  it('checks only messages with uploads or a long text', () => {
    expect(repeatChecked('yes')).toBe(false)
    expect(repeatChecked('continue')).toBe(false)
    expect(repeatChecked(LONG)).toBe(true)
    expect(repeatChecked('look\n/x/.cache/herdr-web/uploads/2026-01-01T10-00-00-000Z-a.jpg')).toBe(true)
  })
})

describe('delivered: coreSend with the app id', () => {
  function deps(reply: () => unknown = () => ({ started: true })) {
    const sends: string[] = []
    const d: CoreInputDeps = {
      call: async (method, params: any) => { if (method === 'terminal.send') sends.push(params.text); const r = reply(); if (r instanceof Error) throw r; return r as never },
      pane: id => ({ id, workspace: 'w1', coreAddress: `m/${id}`, agent: 'codex' }) as Pane,
      panes: () => [],
      refresh: () => {},
      turnSettleMs: 0,
      delivered: createDelivered(memoryStore()),
    }
    return { d, sends }
  }

  it('never types the same id twice, also while the first send still runs', async () => {
    const t = deps()
    const [a, b] = await Promise.all([coreSend(t.d, { pane_id: 't1', text: 'hi', client_id: 'w-a' }), coreSend(t.d, { pane_id: 't1', text: 'hi', client_id: 'w-a' })])
    expect(a).toEqual(b)
    expect(await coreSend(t.d, { pane_id: 't1', text: 'hi', client_id: 'w-a' })).toEqual({ ok: true, started: null, delivered: true })
    expect(t.sends).toEqual(['hi'])
    expect(t.d.delivered!.ids('m/t1')).toEqual(['w-a'])
  })

  it('records nothing for a refused send: its Retry types it', async () => {
    let fail = true
    const t = deps(() => (fail ? new Error('boom') : { started: true }))
    await expect(coreSend(t.d, { pane_id: 't1', text: 'hi', client_id: 'w-a' })).rejects.toBeTruthy()
    expect(t.d.delivered!.has('w-a')).toBe(false)
    fail = false
    await coreSend(t.d, { pane_id: 't1', text: 'hi', client_id: 'w-a' })
    expect(t.sends).toEqual(['hi', 'hi'])
  })

  it('asks before a new message with the same long text, sends it anyway when told', async () => {
    const t = deps()
    await coreSend(t.d, { pane_id: 't1', text: LONG, client_id: 'w-a' })
    await expect(coreSend(t.d, { pane_id: 't1', text: LONG, client_id: 'w-b' })).rejects.toMatchObject({ code: 'already_sent', at: expect.any(Number) })
    // Elsewhere, or a short repeat: sent.
    await coreSend(t.d, { pane_id: 't2', text: LONG, client_id: 'w-c' })
    await coreSend(t.d, { pane_id: 't1', text: 'yes', client_id: 'w-d' })
    await coreSend(t.d, { pane_id: 't1', text: 'yes', client_id: 'w-e' })
    await coreSend(t.d, { pane_id: 't1', text: LONG, client_id: 'w-b', force: true })
    expect(t.sends).toEqual([LONG, LONG, 'yes', 'yes', LONG])
  })

  it('two sends of the same long text at once: the second asks first', async () => {
    const t = deps()
    const [a, b] = await Promise.allSettled([coreSend(t.d, { pane_id: 't1', text: LONG, client_id: 'w-a' }), coreSend(t.d, { pane_id: 't1', text: LONG, client_id: 'w-b' })])
    expect(a.status).toBe('fulfilled')
    expect(b).toMatchObject({ status: 'rejected', reason: { code: 'already_sent' } })
    expect(t.sends).toEqual([LONG])
  })
})
