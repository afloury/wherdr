import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { checkFirst, deliverFirst, queuedFirst, resendFirst, resumeFirst, startTurn, type FirstDeps } from '../server/utils/coordinatorFirst'
import { FIRST_REPLY } from '../shared/pm/coordinator'
import type { CoordinatorRecord } from '../server/utils/pmStore'
import { CoreError } from '../server/utils/core'
import { inTurn } from '../server/utils/terminalTurns'

// Terminals that become idle at a given time (ms after the start), or end; `flaky`: the
// first terminal.get of each (or of those named) fails (a timeout).
function fake(readyAt: Record<string, number>, ended: string[] = [], flaky: boolean | string[] = false) {
  const t0 = Date.now(), sent: [string, string][] = [], log: [string, string][] = [], asked = new Set<string>()
  const recs = new Map<string, CoordinatorRecord>()
  const deps = {
    pollMs: 1, readyWatchMs: 20, queueWatchMs: 2000,
    call: (async (m: string, p: { terminal: string, text?: string }) => {
      if (m === 'terminal.get' && (flaky === true || (Array.isArray(flaky) && flaky.includes(p.terminal))) && !asked.has(p.terminal)) { asked.add(p.terminal); throw new Error('timeout') }
      if (m === 'terminal.get') return ended.includes(p.terminal) ? { state: 'finished' } : { state: 'live', status: Date.now() - t0 >= readyAt[p.terminal]! ? 'idle' : 'working' }
      if (m === 'terminal.read') return { text: 'ready' }
      if (m === 'terminal.send') sent.push([p.terminal, p.text!])
      return {}
    }) as never,
    store: {
      coordinator: async (k: string) => recs.get(k) ?? null,
      saveCoordinator: async (c: CoordinatorRecord) => { recs.set(c.project, c) },
      coordinators: async () => [...recs.values()],
      updateCoordinator: async (k: string, change: (c: CoordinatorRecord | null) => CoordinatorRecord | null) => { const n = change(recs.get(k) ?? null); if (n) recs.set(k, n); return n },
      logProject: async (k: string, e: { text: string }) => { log.push([k, e.text]) },
    },
  } as unknown as FirstDeps
  for (const k of Object.keys(readyAt).concat(ended)) recs.set(k, { project: k, tokenHash: '', terminal: k })
  return { deps, sent, log, recs }
}

describe('first messages of coordinators', () => {
  it('three started at once each get theirs, in order; a slow one once ready, past readyWatchMs', async () => {
    const { deps, sent, log } = fake({ A: 0, B: 30, C: 150 })
    const r = await Promise.all(['A', 'B', 'C'].map(k => deliverFirst(deps, k, k, [`${k} prompt`, `${k} propose`])))
    expect(r).toEqual(['sent', 'sent', 'sent'])
    for (const k of ['A', 'B', 'C']) expect(sent.filter(s => s[0] === k).map(s => s[1])).toEqual([`${k} prompt`, `${k} propose`])
    expect(log).toContainEqual(['C', 'first message queued (not ready yet): typed once it is ready'])
    expect(log).toContainEqual(['C', 'first message sent (2 messages)'])
    expect(log.filter(l => l[0] === 'A')).toEqual([['A', 'first message sent (2 messages)']])
  })

  it('a shell herdr-core kept across its restart while the message waited gets nothing (WHR-689)', async () => {
    const f = fake({ K: 0 })
    const call = f.deps.call as (m: string, p: { terminal: string }) => Promise<unknown>
    const deps = { ...f.deps, call: (async (m: string, p: { terminal: string }) => (m === 'terminal.get' ? { state: 'live', reason: 'stopped_by_restart', status: null } : call(m, p))) as never }
    expect(await deliverFirst(deps, 'K', 'K', ['hello'])).toBe('failed')
    expect(f.sent).toEqual([])
    expect(f.recs.get('K')!.undelivered).toMatchObject({ texts: ['hello'] })
  })

  it('a failure is logged and kept on its record; Send again delivers it', async () => {
    const f = fake({}, ['D'])
    expect(await deliverFirst(f.deps, 'D', 'D', ['hello'])).toBe('failed')
    expect(f.log).toEqual([['D', 'first message not delivered: its session ended before it was ready']])
    expect(f.recs.get('D')!.undelivered).toMatchObject({ texts: ['hello'], why: 'its session ended before it was ready' })
    // Its session ended: Send again starts a new conversation (startCoordinator replays the record's messages).
    const g = fake({ D2: 0 }, ['D'])
    g.recs.set('D', f.recs.get('D')!)
    const restarted = vi.fn(async () => {})
    expect(await resendFirst(g.deps, 'D', restarted)).toEqual({ restarted: true, queued: 1 })
    expect(restarted).toHaveBeenCalledOnce()
    // Its session runs: typed again once it is ready.
    g.recs.get('D')!.terminal = 'D2'
    expect(await resendFirst(g.deps, 'D', restarted)).toEqual({ queued: 1 })
    await expect.poll(() => g.sent).toEqual([['D2', 'hello']])
    await expect.poll(() => g.recs.get('D')!.undelivered).toBeUndefined()
    await expect(resendFirst(g.deps, 'D', restarted)).rejects.toThrow('No first message')
  })

  it('Send again into a running session records the start proposal as the user\'s turn', async () => {
    const f = fake({ P: 0 })
    f.recs.set('P', { project: 'P', tokenHash: '', terminal: 'P', turn: { kind: 'wake', at: 1 }, undelivered: { texts: [FIRST_REPLY], why: 'x', at: 1 } })
    expect(await resendFirst(f.deps, 'P', async () => {})).toEqual({ queued: 1 })
    expect(f.recs.get('P')!.turn).toMatchObject({ kind: 'user', said: FIRST_REPLY })
  })

  it('a send core did not confirm is never typed again: not delivered, left to Send again', async () => {
    const f = fake({ E: 0 })
    const call = f.deps.call
    let tries = 0
    f.deps.call = (async (m: string, p: { terminal: string, text?: string }, t: number) => {
      if (m === 'terminal.send') { tries++; f.sent.push([p.terminal, p.text!]); throw new CoreError('timeout', 'timeout') }
      return call(m, p, t)
    }) as never
    expect(await deliverFirst(f.deps, 'E', 'E', ['prompt', 'propose'])).toBe('failed')
    expect(tries).toBe(1)
    expect(f.recs.get('E')!.undelivered).toMatchObject({ texts: ['prompt', 'propose'], why: expect.stringContaining('did not confirm') })
    expect(f.recs.get('E')!.undelivered!.queued).toBeUndefined()
  })

  it('a fresh start with its messages on its command line: watched until up, a failed status query retried', async () => {
    const f = fake({ E: 30 }, ['F'], true)
    let up = 0
    expect(await deliverFirst(f.deps, 'E', 'E', ['propose'], () => up++, true)).toBe('sent')
    expect(up).toBeGreaterThan(0)
    expect(f.sent).toEqual([])
    expect(f.log).toEqual([['E', 'first message queued (its machine does not answer): given at its start, watched until its session is up'], ['E', 'first message given at its start, its session is up']])
    expect(await deliverFirst(f.deps, 'F', 'F', ['propose'], () => {}, true)).toBe('failed')
    expect(f.recs.get('F')!.undelivered).toMatchObject({ texts: ['propose'], why: 'its session ended before it was ready' })
  })

  it('the user\'s own first message counts as written once it got there, Send again included; another\'s never', async () => {
    const f = fake({ U: 0, W: 0 }, ['X'])
    await deliverFirst(f.deps, 'W', 'W', ['relay'])
    await deliverFirst(f.deps, 'U', 'U', ['hello'], () => {}, false, true)
    await deliverFirst(f.deps, 'X', 'X', ['hello'], () => {}, false, true)
    expect(['W', 'U', 'X'].map(k => typeof f.recs.get(k)!.wroteAt)).toEqual(['undefined', 'number', 'undefined'])
    expect(f.recs.get('X')!.undelivered).toMatchObject({ texts: ['hello'], user: true })
    f.recs.set('U', { project: 'U', tokenHash: '', terminal: 'U', undelivered: { texts: ['hello'], why: 'x', at: 1, user: true } })
    await resendFirst(f.deps, 'U', async () => {})
    await vi.waitFor(() => expect(f.recs.get('U')!.wroteAt).toBeTypeOf('number'))
  })

  it('a trust dialog left for the user (--add-dir, no core status) holds the start past queueWatchMs, said in its log', async () => {
    const f = fake({ R: 0 })
    const dialog = readFileSync(new URL('./fixtures/core-screens/claude-add-dir.txt', import.meta.url), 'utf8')
    const t0 = Date.now(), answeredAt = 120
    f.deps.queueWatchMs = 40
    f.deps.call = (async (m: string) => {
      const answered = Date.now() - t0 >= answeredAt
      if (m === 'terminal.get') return { state: 'live', status: answered ? 'idle' : null }
      if (m === 'terminal.read') return { text: answered ? 'ready' : dialog }
      return {}
    }) as never
    expect(await deliverFirst(f.deps, 'R', 'R', ['propose'], () => {}, true)).toBe('sent')
    expect(Date.now() - t0).toBeGreaterThanOrEqual(answeredAt)
    expect(f.log.map(l => l[1])).toEqual(['first message queued (a dialog waits for an answer): waits until it is answered', 'first message given at its start, its session is up'])
  })

  it('only a real question holds a start, and only up to dialogWatchMs; a screen that looks like a dialog holds nothing', async () => {
    const dialog = readFileSync(new URL('./fixtures/core-screens/claude-add-dir.txt', import.meta.url), 'utf8')
    const resumed = '❯ 1. an old reply listed options\n  Esc to cancel was quoted too\n\n> '
    const run = async (text: string, status: string | null, inArgv: boolean) => {
      const f = fake({ R: 0 })
      Object.assign(f.deps, { queueWatchMs: 30, dialogWatchMs: 150 })
      f.deps.call = (async (m: string) => m === 'terminal.get' ? { state: 'live', status } : m === 'terminal.read' ? { text } : {}) as never
      const t0 = Date.now()
      expect(await deliverFirst(f.deps, 'R', 'R', ['propose'], () => {}, inArgv)).toBe('failed')
      expect(f.recs.get('R')!.undelivered).toMatchObject({ texts: ['propose'], why: expect.stringContaining('was not ready after') })
      expect(f.recs.get('R')!.undelivered!.queued).toBeUndefined()
      return { ms: Date.now() - t0, log: f.log.map(l => l[1]) }
    }
    // The live trust box: held past queueWatchMs, given up at the bound (Send again).
    const real = await run(dialog, null, true)
    expect(real.ms).toBeGreaterThanOrEqual(150)
    expect(real.log[0]).toBe('first message queued (a dialog waits for an answer): waits until it is answered')
    // A resumed conversation whose text matches a dialog: given up after queueWatchMs, at its start or typed.
    for (const inArgv of [true, false]) {
      const fake = await run(resumed, inArgv ? null : 'idle', inArgv)
      expect(fake.ms).toBeLessThan(150)
      expect(fake.log[0]).not.toContain('a dialog waits')
    }
  })

  it('queued messages stay on the record until typed; after a restart the rest is typed, or given up', async () => {
    // Its record says what is left once the first one is typed, then nothing.
    const f = fake({ C: 0 }), saved: unknown[] = []
    const update = f.deps.store.updateCoordinator
    f.deps.store.updateCoordinator = async (k, change) => { const c = await update(k, change); saved.push(c?.undelivered?.texts); return c }
    f.recs.get('C')!.undelivered = queuedFirst(['one', 'two'])
    expect(await deliverFirst(f.deps, 'C', 'C', ['one', 'two'])).toBe('sent')
    // Each is on the record as given before it is typed.
    expect(saved).toEqual([['one', 'two'], ['two'], ['two'], undefined])
    // A restart: G still runs and gets what is left (its first lookup times out); H's session ended, given up and logged.
    const g = fake({ G: 0 }, ['H'], ['G'])
    g.recs.get('G')!.undelivered = queuedFirst(['two'])
    g.recs.get('H')!.undelivered = queuedFirst(['hi'])
    await resumeFirst(g.deps as never)
    await expect.poll(() => g.sent).toEqual([['G', 'two']])
    await expect.poll(() => g.recs.get('G')!.undelivered).toBeUndefined()
    expect(g.log).toContainEqual(['H', 'first message given up: its session ended while wherdr restarted'])
    expect(g.recs.get('H')!.undelivered).toEqual({ texts: ['hi'], why: 'its session ended while wherdr restarted', at: expect.any(Number) })
  })

  // K's sends are typed or not, their answer lost while `lost`; its conversation holds `lines`
  // (null: it cannot be read) under `session`, K its terminal.
  function unsure() {
    const f = fake({ K: 0 })
    const call = f.deps.call
    const s = { ...f, lost: true, lines: [] as { role: string, text: string, ts: string }[] | null, panes: ['K'], session: 's1' as string | undefined, guessed: false }
    f.deps.call = (async (m: string, p: { terminal: string, text?: string }, t: number) => {
      const r = await call(m, p, t)
      if (m === 'terminal.send' && s.lost) throw new CoreError('disconnected', 'connection lost')
      return r
    }) as never
    Object.assign(f.deps, { panes: () => s.panes.map(coreAddress => ({ coreAddress })), readChat: async () => s.lines ? { available: true, items: s.lines, start: 0, session: s.session, guessed: s.guessed } : { available: false } })
    return s
  }
  const said = (text: string, at: number, role = 'user') => ({ role, text, ts: new Date(at).toISOString() })

  it('Check delivery finds a message whose answer was lost, once its conversation reads again; it types nothing', async () => {
    const s = unsure()
    await deliverFirst(s.deps, 'K', 'K', ['hello', 'propose'])
    // Still reconnecting: no terminal listed, then a conversation that cannot be read.
    s.panes = []
    expect(await checkFirst(s.deps, 'K')).toEqual({ confirmed: false })
    s.panes = ['K']
    s.lines = null
    expect(await checkFirst(s.deps, 'K')).toEqual({ confirmed: false })
    s.lines = [said('hello\n', Date.now())]
    expect(await checkFirst(s.deps, 'K')).toEqual({ confirmed: true })
    expect(s.sent).toEqual([['K', 'hello']])
    // The one never typed is left to Send again, which types that one only.
    expect(s.recs.get('K')!.undelivered).toMatchObject({ texts: ['propose'], why: 'not typed yet' })
    await expect(checkFirst(s.deps, 'K')).rejects.toMatchObject({ code: 'not_found' })
    s.lost = false
    await resendFirst(s.deps, 'K', async () => {})
    await expect.poll(() => s.recs.get('K')!.undelivered).toBeUndefined()
    expect(s.sent).toEqual([['K', 'hello'], ['K', 'propose']])
  })

  it('a message that never arrived stays not confirmed: an earlier line, other words or the agent\'s own prove nothing; a late line does', async () => {
    const s = unsure()
    await deliverFirst(s.deps, 'K', 'K', ['hello'])
    const at = s.recs.get('K')!.undelivered!.given![0]!.at
    s.lines = [said('hello', at - 1), said('hello there', at + 1), said('hello', at + 1, 'assistant'), { ...said('hello', at), ts: '' }]
    expect(await checkFirst(s.deps, 'K')).toEqual({ confirmed: false })
    expect(s.recs.get('K')!.undelivered).toMatchObject({ texts: ['hello'], unsure: 's1', given: [{ text: 'hello', at }] })
    s.lines.push(said('hello', at + 600_000))
    expect(await checkFirst(s.deps, 'K')).toEqual({ confirmed: true })
    expect(s.sent).toHaveLength(1)
  })

  it('one line never confirms two sends of the same words', async () => {
    const s = unsure()
    await deliverFirst(s.deps, 'K', 'K', ['hello'])
    s.recs.get('K')!.undelivered!.given![0]!.at -= 1000
    await resendFirst(s.deps, 'K', async () => {})
    await expect.poll(() => s.sent.length === 2 && !s.recs.get('K')!.undelivered?.queued).toBe(true)
    const second = s.recs.get('K')!.undelivered!.given![1]!.at
    for (const lines of [[second - 1], [second + 1], [second + 1, second + 1], [second - 2, second - 1]]) {
      s.lines = lines.map(at => said('hello', at))
      expect(await checkFirst(s.deps, 'K')).toEqual({ confirmed: false })
    }
    s.lines = [said('hello', second - 1), said('hello', second + 1)]
    expect(await checkFirst(s.deps, 'K')).toEqual({ confirmed: true })
    // The first of two same messages was confirmed by herdr-core: its line is not the second's.
    const t = unsure(), call = t.deps.call
    t.deps.call = (async (m: string, p: object, ms: number) => { if (m === 'terminal.send') t.lost = t.sent.length > 0; return call(m, p, ms) }) as never
    await deliverFirst(t.deps, 'K', 'K', ['yes', 'yes'])
    t.lines = [said('yes', Date.now() + 1)]
    expect(await checkFirst(t.deps, 'K')).toEqual({ confirmed: false })
  })

  it('a Send again that types nothing leaves the message as unsure as it was', async () => {
    const s = unsure()
    await deliverFirst(s.deps, 'K', 'K', ['hello'])
    const before = s.recs.get('K')!.undelivered!.unsure
    Object.assign(s.deps, { queueWatchMs: 20 })
    const call = s.deps.call
    s.deps.call = (async (m: string, p: object, ms: number) => m === 'terminal.get' ? { state: 'live', status: 'working' } : call(m, p, ms)) as never
    await resendFirst(s.deps, 'K', async () => {})
    await expect.poll(() => s.recs.get('K')!.undelivered?.queued).toBeUndefined()
    expect(s.recs.get('K')!.undelivered).toMatchObject({ why: expect.stringContaining('was not ready'), unsure: before })
    expect(s.sent).toHaveLength(1)
  })

  it('a session or record changed while its conversation is read is left as it is', async () => {
    for (const change of [{ terminal: 'NEW' }, { undelivered: { texts: ['other'], why: 'x', at: 1 } }, { undelivered: queuedFirst(['hello']) }]) {
      const s = unsure()
      await deliverFirst(s.deps, 'K', 'K', ['hello'])
      const changed = { ...s.recs.get('K')!, ...change }
      s.deps.readChat = (async () => { s.recs.set('K', changed); return { available: true, items: [said('hello', Date.now())], session: 's1' } }) as never
      await expect(checkFirst(s.deps, 'K')).rejects.toMatchObject({ code: 'not_found' })
      expect(s.recs.get('K')).toEqual(changed)
      expect(s.sent).toHaveLength(1)
    }
    // A new session before the check: another terminal's conversation holding the words is not looked at.
    const s = unsure()
    await deliverFirst(s.deps, 'K', 'K', ['hello'])
    s.panes = ['NEW']
    s.lines = [said('hello', Date.now())]
    expect(await checkFirst(s.deps, 'K')).toEqual({ confirmed: false })
  })

  it('only the conversation it was given to confirms it: not another one in the same terminal, nor a guess', async () => {
    const s = unsure()
    await deliverFirst(s.deps, 'K', 'K', ['hello'])
    s.lines = [said('hello', Date.now())]
    for (const other of [{ session: 's2' }, { guessed: true }, { session: undefined }]) {
      Object.assign(s, { session: 's1', guessed: false }, other)
      expect(await checkFirst(s.deps, 'K')).toEqual({ confirmed: false })
    }
    Object.assign(s, { session: 's1', guessed: false })
    expect(await checkFirst(s.deps, 'K')).toEqual({ confirmed: true })
    // Not known when it was given: nothing to check it against.
    for (const unknown of [{ guessed: true }, { lines: null }]) {
      const t = unsure()
      Object.assign(t, unknown)
      await deliverFirst(t.deps, 'K', 'K', ['hello'])
      await expect(checkFirst(t.deps, 'K')).rejects.toMatchObject({ code: 'not_found' })
    }
  })

  it('a line typed by the writer before it, while it waited its turn, does not count', async () => {
    const s = unsure(), writer = Promise.withResolvers<void>(), waits = Promise.withResolvers<void>()
    void inTurn('K', () => writer.promise, 0)
    s.deps.inTurn = (terminal, run) => { waits.resolve(); return inTurn(terminal, () => run(s.deps.call), 0) }
    const done = deliverFirst(s.deps, 'K', 'K', ['hello'])
    await waits.promise
    const now = vi.spyOn(Date, 'now')
    const earlier = Date.now() + 5
    s.lines = [said('hello', earlier)]
    now.mockReturnValue(earlier + 5)
    writer.resolve()
    await done
    now.mockRestore()
    expect(s.sent).toEqual([['K', 'hello']])
    expect(await checkFirst(s.deps, 'K')).toEqual({ confirmed: false })
  })

  it('a line from while the send was being put on the record does not count, nor any when its time was never kept', async () => {
    const s = unsure(), update = s.deps.store.updateCoordinator, now = vi.spyOn(Date, 'now')
    s.recs.get('K')!.undelivered = queuedFirst(['hello'])
    let sentAt = 0
    s.deps.store.updateCoordinator = async (k, change) => {
      const c = await update(k, change)
      if (!sentAt) {
        const t = Date.now()
        s.lines = [said('hello', t + 5)]
        now.mockReturnValue(sentAt = t + 11)
      }
      return c
    }
    await deliverFirst(s.deps, 'K', 'K', ['hello'])
    now.mockRestore()
    expect(await checkFirst(s.deps, 'K')).toEqual({ confirmed: false })
    expect(s.recs.get('K')!.undelivered!.given).toEqual([{ text: 'hello', at: sentAt }])
    // wherdr stopped before it kept the time of an earlier send.
    s.recs.get('K')!.undelivered!.given!.unshift({ text: 'hello' })
    s.lines = [said('hello', sentAt), said('hello', sentAt + 1)]
    expect(await checkFirst(s.deps, 'K')).toEqual({ confirmed: false })
    s.recs.get('K')!.undelivered!.given!.shift()
    expect(await checkFirst(s.deps, 'K')).toEqual({ confirmed: true })
  })

  it('every earlier send of the same words needs its own line: spaces around them aside, confirmed or not', async () => {
    const s = unsure()
    // 'hello ' is confirmed by herdr-core, then 'hello' is not.
    const call = s.deps.call
    s.deps.call = (async (m: string, p: object, ms: number) => { if (m === 'terminal.send') s.lost = s.sent.length > 0; return call(m, p, ms) }) as never
    await deliverFirst(s.deps, 'K', 'K', ['hello ', 'hello'])
    s.lines = [said('hello', Date.now() + 1)]
    expect(await checkFirst(s.deps, 'K')).toEqual({ confirmed: false })
    // Three sends: the first unsure, its Send again confirmed, the next one unsure.
    const t = unsure(), call3 = t.deps.call
    t.recs.get('K')!.undelivered = queuedFirst(['hello', 'hello'])
    t.deps.call = (async (m: string, p: object, ms: number) => { if (m === 'terminal.send') t.lost = t.sent.length !== 1; return call3(m, p, ms) }) as never
    await deliverFirst(t.deps, 'K', 'K', ['hello', 'hello'])
    await resendFirst(t.deps, 'K', async () => {})
    await expect.poll(() => t.sent.length === 3 && !t.recs.get('K')!.undelivered?.queued).toBe(true)
    const after = Date.now() + 1
    t.lines = [said('hello', after), said('hello', after + 1)]
    expect(await checkFirst(t.deps, 'K')).toEqual({ confirmed: false })
    t.lines.push(said('hello', after + 2))
    expect(await checkFirst(t.deps, 'K')).toEqual({ confirmed: true })
  })

  it('a send herdr-core refused needs no line', async () => {
    const s = unsure(), call = s.deps.call
    let refused = false
    s.deps.call = (async (m: string, p: object, ms: number) => {
      if (m === 'terminal.send' && !refused) { refused = true; throw new Error('refused') }
      return call(m, p, ms)
    }) as never
    await deliverFirst(s.deps, 'K', 'K', ['hello'])
    expect(s.recs.get('K')!.undelivered!.given).toHaveLength(1)
  })

  it('two Send again at once send it once, or start one session; a failed start leaves it to Send again', async () => {
    const s = unsure()
    await deliverFirst(s.deps, 'K', 'K', ['hello'])
    const both = await Promise.allSettled([resendFirst(s.deps, 'K', async () => {}), resendFirst(s.deps, 'K', async () => {})])
    expect(both.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    await expect.poll(() => s.recs.get('K')!.undelivered?.queued).toBeUndefined()
    expect(s.sent).toHaveLength(2)
    expect(s.recs.get('K')!.undelivered!.given).toHaveLength(2)
    const g = fake({}, ['G']), was = { texts: ['hello'], why: 'x', at: 1 }
    g.recs.get('G')!.undelivered = was
    const restart = vi.fn(async () => { throw new Error('no room') })
    await Promise.allSettled([resendFirst(g.deps, 'G', restart), resendFirst(g.deps, 'G', restart)])
    expect(restart).toHaveBeenCalledOnce()
    expect(g.recs.get('G')!.undelivered).toEqual(was)
  })

  it('messages on the command line of a program never seen ready cannot be checked, but count as given; not once its session ended', async () => {
    const s = unsure()
    Object.assign(s.deps, { queueWatchMs: 20 })
    const call = s.deps.call
    let status: string | null = null
    s.deps.call = (async (m: string, p: object, ms: number) => m === 'terminal.get' ? { state: 'live', status } : call(m, p, ms)) as never
    expect(await deliverFirst(s.deps, 'K', 'K', ['hello'], () => {}, true)).toBe('failed')
    await expect(checkFirst(s.deps, 'K')).rejects.toMatchObject({ code: 'not_found' })
    // Its dialog answered, then sent again: one line may be the command line's.
    status = 'idle'
    await resendFirst(s.deps, 'K', async () => {})
    await expect.poll(() => s.recs.get('K')!.undelivered?.unsure).toBe('s1')
    s.lines = [said('hello', Date.now() + 1)]
    expect(await checkFirst(s.deps, 'K')).toEqual({ confirmed: false })
    const g = fake({}, ['G'])
    await deliverFirst(g.deps, 'G', 'G', ['hello'], () => {}, true)
    expect(g.recs.get('G')!.undelivered!.given).toBeUndefined()
  })

  it('starts go one after another: each once the one before is up, at most startGapMs', async () => {
    const order: string[] = []
    const first = await startTurn({ startGapMs: 5000 })
    const second = startTurn({ startGapMs: 5000 }).then((up) => { order.push('second'); return up })
    await new Promise(r => setTimeout(r, 20))
    order.push('first up')
    first()
    ;(await second)()
    expect(order).toEqual(['first up', 'second'])
    // One never up: the next goes after the gap.
    await startTurn({ startGapMs: 5000 })
    const t = Date.now()
    ;(await startTurn({ startGapMs: 30 }))()
    expect(Date.now() - t).toBeGreaterThanOrEqual(25)
  })
})
