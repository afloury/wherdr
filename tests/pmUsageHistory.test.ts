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
    expect(await h.read('24h')).toEqual({ from: T0 - DAY, to: T0, top: [] })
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
    const expected = [{ mb: 300, mbPeak: 1100, cores: 0.88, coresPeak: 2, cpuHours: 210 / 3600 }]
    expect((await after.read('24h')).top).toMatchObject(expected)
    await after.close()
    expect((await after.read('24h')).top).toMatchObject(expected)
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
