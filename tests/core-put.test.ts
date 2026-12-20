import { describe, expect, it } from 'vitest'
import { CoreError } from '../server/utils/core'
import { CORE_PUT_MAX, PIECE, corePut, corePutAttachment, corePutFile } from '../server/utils/corePut'
import type { CoreInputDeps } from '../server/utils/coreInput'
import type { Pane } from '../shared/types'

function deps(reply: (method: string, params: any) => unknown = () => ({ path: '/m/t1.files/x' })) {
  const calls: [string, any, number][] = []
  const panes = [{ id: 'w1:p1', coreAddress: 'box/t1', agent: 'claude' }, { id: 'w1:p2' }] as Pane[]
  const d: CoreInputDeps = {
    call: async (method, params, timeout) => { calls.push([method, params, timeout]); const r = reply(method, params); if (r instanceof Error) throw r; return r as never },
    pane: id => panes.find(p => p.id === id), panes: () => panes, refresh: () => {},
  }
  return { d, calls }
}

describe('terminal.put', () => {
  it('sends base64 to the pane\'s full address and returns the path once', async () => {
    const t = deps()
    expect(await corePut(t.d, 'w1:p1', 'a.png', Buffer.from('hi'))).toBe('/m/t1.files/x')
    expect(t.calls).toEqual([['terminal.put', { terminal: 'box/t1', name: 'a.png', data: 'aGk=' }, 60000]])
  })
  it('refuses unknown panes, empty data and more than 8 MB with a clear message', async () => {
    const t = deps()
    await expect(corePut(t.d, 'nope', 'a', Buffer.from('x'))).rejects.toMatchObject({ code: 'bad_pane' })
    await expect(corePut(t.d, 'w1:p2', 'a', Buffer.from('x'))).rejects.toMatchObject({ code: 'bad_pane' })
    await expect(corePut(t.d, 'w1:p1', 'a', Buffer.alloc(0))).rejects.toMatchObject({ code: 'empty' })
    await expect(corePut(t.d, 'w1:p1', 'a', Buffer.alloc(CORE_PUT_MAX + 1))).rejects.toMatchObject({ code: 'too_large', message: 'File too large for herdr-core (8 MB max)' })
    expect(t.calls).toHaveLength(0)
  })
  it('maps core failures without retrying', async () => {
    const t = deps(() => new CoreError('unreachable', 'x'))
    await expect(corePut(t.d, 'w1:p1', 'a', Buffer.from('x'))).rejects.toMatchObject({ code: 'unreachable' })
    expect(t.calls).toHaveLength(1)
  })
  it('keeps the checks of attachments and the safe extension of pasted files', async () => {
    const t = deps()
    const r = await corePutAttachment(t.d, 'w1:p1', 'notes.md', Buffer.from('# hi'))
    expect(r).toMatchObject({ path: '/m/t1.files/x', kind: 'text', ref: '@/m/t1.files/x' })
    expect(r.name).toMatch(/-notes\.md$/)
    await expect(corePutAttachment(t.d, 'w1:p1', 'a.zip', Buffer.from('PK'))).rejects.toMatchObject({ code: 'unsupported' })
    const f = await corePutFile(t.d, 'w1:p1', 'png', Buffer.from('x'))
    expect(f.name).toMatch(/\.png$/)
  })
})

// The fake core's framed connection: rpc.discover lists the methods given.
function framed(methods: string[], fail?: (method: string, params: any) => Error | undefined) {
  const t = deps()
  const calls: [string, any][] = []
  let closed = 0
  t.d.framed = async () => ({
    call: async (method: string, params: any = {}) => {
      calls.push([method, params])
      const e = fail?.(method, params)
      if (e) throw e
      if (method === 'rpc.discover') return { methods: methods.map(name => ({ name })) } as never
      if (method === 'terminal.put_finish') return { path: '/m/t1.files/big' } as never
      return {} as never
    },
    close: () => { closed++ },
  })
  return { ...t, framed: calls, closed: () => closed }
}
const PIECES = ['terminal.put_begin', 'terminal.put_chunk', 'terminal.put_finish', 'terminal.put_abort']

describe('terminal.put in pieces', () => {
  it('sends a large file in growing pieces that add up to it, then finishes once', async () => {
    const t = framed(PIECES)
    const data = Buffer.alloc(CORE_PUT_MAX, 7)
    expect(await corePut(t.d, 'w1:p1', 'big.bin', data)).toBe('/m/t1.files/big')
    const [begin, ...rest] = t.framed.slice(1)
    expect(begin).toEqual(['terminal.put_begin', { terminal: 'box/t1', name: 'big.bin', bytes: data.length, transfer: expect.stringMatching(/^[0-9a-f]{32}$/) }])
    const chunks = rest.filter(([m]) => m === 'terminal.put_chunk').map(([, p]) => p)
    expect(chunks.every(c => c.transfer === begin![1].transfer)).toBe(true)
    let at = 0
    for (const c of chunks) { expect(c.offset).toBe(at); at += Buffer.from(c.data, 'base64').length }
    expect(at).toBe(data.length)
    expect(Buffer.from(chunks[0].data, 'base64').length).toBe(PIECE.first)
    expect(Math.max(...chunks.map(c => Buffer.from(c.data, 'base64').length))).toBe(PIECE.max)
    expect(rest.at(-1)).toEqual(['terminal.put_finish', { transfer: begin![1].transfer }])
    expect(t.calls).toHaveLength(0)
    expect(t.closed()).toBe(1)
  })
  it('aborts the transfer when a piece fails mid-way, and never retries', async () => {
    const t = framed(PIECES, (m, p) => (m === 'terminal.put_chunk' && p.offset > 0 ? new CoreError('disconnected', 'machine link lost') : undefined))
    await expect(corePut(t.d, 'w1:p1', 'big.bin', Buffer.alloc(1024 * 1024))).rejects.toMatchObject({ code: 'unreachable' })
    const methods = t.framed.map(([m]) => m)
    expect(methods).toEqual(['rpc.discover', 'terminal.put_begin', 'terminal.put_chunk', 'terminal.put_chunk', 'terminal.put_abort'])
    expect(t.framed.at(-1)![1].transfer).toBe(t.framed[1]![1].transfer)
    expect(t.calls).toHaveLength(0)
    expect(t.closed()).toBe(1)
  })
  it('falls back to one terminal.put on a core older than 0.1.22', async () => {
    const t = framed(['terminal.put'])
    expect(await corePut(t.d, 'w1:p1', 'a.png', Buffer.from('hi'))).toBe('/m/t1.files/x')
    expect(t.framed.map(([m]) => m)).toEqual(['rpc.discover'])
    expect(t.calls).toEqual([['terminal.put', { terminal: 'box/t1', name: 'a.png', data: 'aGk=' }, 60000]])
    expect(t.closed()).toBe(1)
  })
})
