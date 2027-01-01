import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createUsageHistory } from '../server/utils/pmUsageHistory'

const MIN = 60_000, DAY = 86_400_000, T0 = Date.parse('2026-03-10T12:00:00Z')
let root = '', dir = '', clock = T0
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-history-'))
  dir = path.join(root, 'usage-history')
  clock = T0
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

const open = (days = 7) => {
  const h = createUsageHistory({ dir, now: () => clock })
  if (days) h.tick(clock, days)
  return h
}
const line = (id: string, mb: number, secs?: number, machine = 'host-a') => ({ id, machine, mb, secs })
const name = (n = 0) => `${new Date(T0 - n * DAY).toISOString().slice(0, 10)}.jsonl`
const file = (n = 0) => path.join(dir, name(n))
const seed = (n: number, ...lines: string[]) => {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file(n), lines.join('\n'))
}
const entry = (t: number, rows: unknown[]) => JSON.stringify({ t, m: { 'host-a': rows } })

describe('recording', () => {
  it('sums a worker and reviewer before peaks, saving only ids, machines, numbers and times', async () => {
    const h = open()
    const worker = { ...line('DEMO-1', 300), title: 'private', role: 'worker', cwd: '/home/user' }
    h.record(T0, [worker, line('DEMO-1', 100), line('DEMO', 1000, 0, 'laptop')])
    h.record(T0 + MIN, [line('DEMO-1', 100, 30), line('DEMO-1', 400, 60), line('DEMO', 800, 0, 'laptop')], MIN)
    h.tick(T0 + 5 * MIN, 7)
    await h.close()
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ t: T0, m: {
      'host-a': [['DEMO-1', 450, 500, 2, 90, 60, 1.5]], laptop: [['DEMO', 900, 1000, 2, 0, 60, 0]],
    } })
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600)
  })

  it('omits CPU for the entire task look if one time is unknown', async () => {
    const h = open()
    h.record(T0, [line('DEMO-1', 200), line('DEMO-1', 400, 30), line('DEMO', 100, 12)], MIN)
    expect((await h.read('24h')).top).toEqual([
      { id: 'DEMO-1', machine: 'host-a', task: true, mb: 600, mbPeak: 600 },
      { id: 'DEMO', machine: 'host-a', mb: 100, mbPeak: 100, cores: 0.2, coresPeak: 0.2, cpuHours: 12 / 3600 },
    ])
  })

  it('creates no folder by default', async () => {
    const h = open(0)
    h.record(T0, [line('DEMO', 500)])
    h.tick(T0 + 5 * MIN, 0)
    await h.close()
    expect(fs.existsSync(dir)).toBe(false)
  })

  it('drops unfinished readings on switch-off and hides the saved ones immediately', async () => {
    const h = open()
    h.record(T0, [line('DEMO', 500)])
    h.tick(T0 + 5 * MIN, 7)
    h.record(T0 + 5 * MIN, [line('DEMO-1', 400)])
    h.tick(T0 + 6 * MIN, 0)
    h.record(T0 + 6 * MIN, [line('DEMO-2', 300)])
    await h.close()
    expect(await h.read('24h', 'DEMO', 'host-a')).toEqual({ from: T0 - DAY, to: T0, step: 5 * MIN, top: [], points: [] })
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).t).toBe(T0)
  })

  it('warns once without throwing if it cannot write', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fs.writeFileSync(dir, 'not a directory')
    const h = open()
    for (const m of [0, 5, 10]) h.record(T0 + m * MIN, [line('DEMO', 500)])
    await h.close()
    expect(warn).toHaveBeenCalledTimes(1)
    expect((await h.read('24h')).top).toEqual([])
  })

  it('caps a day at 2 MB and warns once for that day', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const size = 2 * 1024 * 1024 - 20
    seed(0, 'x'.repeat(size))
    const h = open()
    for (const m of [0, 5]) h.record(T0 + m * MIN, [line('DEMO', 500)])
    await h.close()
    expect(fs.statSync(file()).size).toBe(size)
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('retention', () => {
  it.each([0, 30])('prunes only expired days at first tick (%i), a shorter choice and a new day', async (days) => {
    for (const n of [0, 7, 8, 30, 31]) seed(n, '{}')
    const other = ['notes.jsonl', '2025-01-01.jsonl.bak', '2025-02-30.jsonl', '2025-01-01.txt']
    for (const f of other) fs.writeFileSync(path.join(dir, f), 'kept')
    const h = open(0)
    const kept = async (at: number, keep: number, ns: number[]) => {
      h.tick(at, keep)
      await h.close()
      expect(fs.readdirSync(dir).sort()).toEqual([...ns.map(name), ...other].sort())
    }
    await kept(T0, days, [0, 7, 8, 30])
    await kept(T0 + MIN, 7, [0, 7])
    await kept(T0 + DAY, 7, [0])
  })

  it('excludes earlier intervals within a retained day', async () => {
    seed(7, entry(T0 - 7 * DAY - 5 * MIN, [['DEMO', 10, 10, 1]]))
    expect((await open(7).read('30d')).top).toEqual([])
    expect((await open(14).read('30d')).top).toHaveLength(1)
  })
})

describe('reading', () => {
  it('skips damaged lines and rows, and an append after a torn line survives', async () => {
    seed(0, 'null', 'garbage', entry(T0, [null, ['DEMO', -1, 5, 1], ['DEMO', 'x', 5, 1], ['DEMO', 1], ['DEMO', 1, 5, 0], ['__proto__', 900, 900, 1]]), '{"t":1,"m":')
    const h = open()
    h.record(T0, [line('DEMO-1', 500)])
    await h.close()
    expect((await h.read('24h')).top).toEqual([
      { id: '__proto__', machine: 'host-a', mb: 900, mbPeak: 900 },
      { id: 'DEMO-1', task: true, machine: 'host-a', mb: 500, mbPeak: 500 },
    ])
  })

  it('weighs a restarted interval by looks and measured seconds', async () => {
    const before = open()
    for (const m of [0, 1, 2, 3]) before.record(T0 + m * MIN, [line('DEMO', 100, 30)], m ? MIN : undefined)
    await before.close()
    const after = open()
    after.record(T0 + 4 * MIN, [line('DEMO', 1100, 120)], MIN)
    clock = T0 + 5 * MIN
    const expected = { mb: 300, mbPeak: 1100, cores: 0.88, coresPeak: 2 }
    for (const saved of [false, true]) {
      if (saved) await after.close()
      const r = await after.read('24h', 'DEMO', 'host-a')
      expect(r.top).toMatchObject([{ ...expected, cpuHours: 210 / 3600 }])
      expect(r.points).toEqual([{ at: T0, to: clock, ...expected }])
    }
  })

  it('averages by looks and measured seconds and keeps peaks for each step', async () => {
    const first = T0 - 120 * MIN
    seed(0, ...Array.from({ length: 24 }, (_, i) => entry(first + i * 5 * MIN, [
      i ? ['DEMO', 100, 110, 1, 30, 60, 0.5] : ['DEMO', 400, 500, 3, 240, 120, 3],
    ])).reverse())
    const h = open(30)
    for (const [range, minutes, count, mb, cores] of [
      ['24h', 5, 24, 400, 2], ['7d', 30, 4, 213, 0.93], ['30d', 120, 1, 135, 0.62],
    ] as const) {
      const r = await h.read(range, 'DEMO', 'host-a')
      expect(r.step).toBe(minutes * MIN)
      expect(r.points).toHaveLength(count)
      expect(r.points[0]).toEqual({ at: first, to: first + r.step, mb, mbPeak: 500, cores, coresPeak: 3 })
      expect(r.top).toMatchObject([{ mb: 135, mbPeak: 500, cores: 0.62, coresPeak: 3, cpuHours: 930 / 3600 }])
    }
  })

  it.each([['7d', 25], ['30d', 115]] as const)('keeps gaps in %s and joins consecutive steps', async (range, gap) => {
    const h = open(30), first = T0 - 5 * MIN, last = T0 + gap * MIN
    h.record(first, [line('DEMO', 100), line('DEMO-1', 200)])
    for (let t = T0; t < last; t += 5 * MIN) h.record(t, [line('DEMO-1', 200)])
    h.record(last, [line('DEMO', 300), line('DEMO-1', 200)])
    clock = last
    const broken = (await h.read(range, 'DEMO', 'host-a')).points
    expect(broken.map(p => [p.at, p.to])).toEqual([[first, T0], [last, last + 5 * MIN]])
    const whole = (await h.read(range, 'DEMO-1', 'host-a')).points
    expect(whole.map(p => [p.at, p.to])).toEqual([[first, T0], [T0, last + 5 * MIN]])
  })

  it.each(['24h', '7d', '30d'] as const)('keeps a time with memory but no CPU apart over %s', async (range) => {
    const h = open(30)
    for (let i = 0; i < 15; i++) h.record(T0 + i * MIN, [line('DEMO-1', 300, i >= 5 && i < 10 ? undefined : 60)], MIN)
    clock = T0 + 15 * MIN
    expect((await h.read(range, 'DEMO-1', 'host-a')).points.map(p => [p.at, p.to, p.mb, p.cores])).toEqual([
      [T0, T0 + 5 * MIN, 300, 1],
      [T0 + 5 * MIN, T0 + 10 * MIN, 300, undefined],
      [T0 + 10 * MIN, T0 + 15 * MIN, 300, 1],
    ])
  })

  it('orders the unsaved interval inside a step without bridging a missing interval', async () => {
    seed(0, entry(T0, [['DEMO', 300, 300, 1]]), entry(T0 - 10 * MIN, [['DEMO', 200, 200, 1]]))
    const h = open()
    h.record(T0 - 25 * MIN, [line('DEMO', 100)])
    const r = await h.read('7d', 'DEMO', 'host-a')
    expect(r.points.map(p => [p.at, p.to, p.mb])).toEqual([
      [T0 - 25 * MIN, T0 - 20 * MIN, 100], [T0 - 10 * MIN, T0 - 5 * MIN, 200], [T0, T0 + 5 * MIN, 300],
    ])
    for (const [id, machine] of [[undefined, 'host-a'], ['DEMO-1', 'host-a'], ['DEMO', 'laptop']]) {
      const other = await h.read('7d', id, machine)
      expect(other.points).toEqual([])
      expect(other.top).toEqual(r.top)
    }
  })

  it.each(['unsaved', 'saved'])('counts measured processor seconds in %s partial intervals', async (how) => {
    const h = open()
    h.record(T0 + MIN, [line('DEMO-1', 500, 90)], MIN)
    for (const m of [1, 2, 3, 4]) h.record(T0 + m * MIN, [line('DEMO-2', 500, 30)], MIN)
    if (how === 'saved') await h.close()
    clock = T0 + 5 * MIN
    expect((await h.read('24h')).top).toMatchObject([
      { id: 'DEMO-1', cores: 1.5, cpuHours: 90 / 3600 },
      { id: 'DEMO-2', cores: 0.5, cpuHours: 120 / 3600 },
    ])
  })
})
