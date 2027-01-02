// One line per 5 minutes in DATA_DIR/usage-history/YYYY-MM-DD.jsonl (UTC):
// { t: interval start, m: { machine: [[id, mb, mbPeak, looks, cpuSeconds?, cpuSpan?, coresPeak?]] } }
// Looks and measured seconds weight the parts of an interval split by a restart.
import fs from 'node:fs/promises'
import path from 'node:path'
import { USAGE_HISTORY_MAX_DAYS, USAGE_INTERVAL, USAGE_RANGES, type UsageHistory, type UsageRange, type UsageTop } from '../../shared/pm/usageHistory'
import { DATA_DIR } from './env'

const DAY = 86_400_000, DAY_FILE_MAX = 2 * 1024 * 1024
const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10)
const start = (at: number) => Math.floor(at / USAGE_INTERVAL) * USAGE_INTERVAL
const cents = (x: number) => Math.round(x * 100) / 100
const fine = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0

interface UsageReading { id: string, machine: string, mb: number, secs?: number }
interface Sum { n: number, mb: number, peak: number, secs: number, span: number, coresPeak: number }
type Machines = Map<string, Map<string, Sum>>
function inner<K, V>(map: Map<K, Map<string, V>>, key: K) {
  let m = map.get(key)
  if (!m) map.set(key, m = new Map())
  return m
}
function add<K>(map: Map<K, Sum>, key: K, mb: number, peak: number, n: number, secs: number, span: number, coresPeak: number) {
  let s = map.get(key)
  if (!s) map.set(key, s = { n: 0, mb: 0, peak: 0, secs: 0, span: 0, coresPeak: 0 })
  s.n += n, s.mb += mb, s.peak = Math.max(s.peak, peak)
  s.secs += secs, s.span += span, s.coresPeak = Math.max(s.coresPeak, coresPeak)
}
const figures = (s: Sum) => ({
  mb: Math.round(s.mb / s.n), mbPeak: Math.round(s.peak),
  ...(s.span ? { cores: cents(s.secs / s.span), coresPeak: cents(s.coresPeak) } : {}),
})
const entryOf = (t: number, machines: Machines) => ({
  t,
  m: Object.fromEntries([...machines].map(([machine, ids]) => [machine, [...ids].map(([id, s]) => {
    const row = [id, Math.round(s.mb / s.n), Math.round(s.peak), s.n]
    if (s.span) row.push(cents(s.secs), cents(s.span), cents(s.coresPeak))
    return row
  })])),
})

function merge(total: Machines, entry: unknown, since: number, to: number, intervals: Map<number, Sum>, selectedId?: string, selectedMachine?: string) {
  const { t, m } = (entry ?? {}) as { t?: unknown, m?: unknown }
  if (!fine(t) || t % USAGE_INTERVAL || t < since || t > to || !m || typeof m !== 'object' || Array.isArray(m)) return
  for (const [machine, rows] of Object.entries(m)) {
    if (!Array.isArray(rows)) continue
    for (const row of rows) {
      if (!Array.isArray(row) || (row.length !== 4 && row.length !== 7)) continue
      const [id, mb, peak, n, secs = 0, span = 0, coresPeak = 0] = row
      if (typeof id !== 'string' || !id || !Number.isSafeInteger(n) || n <= 0 || !fine(mb) || !fine(peak)) continue
      if (row.length === 7 && (!fine(secs) || !fine(span) || !span || !fine(coresPeak))) continue
      add(inner(total, machine), id, mb * n, peak, n, secs, span, coresPeak)
      if (id === selectedId && machine === selectedMachine) add(intervals, t, mb * n, peak, n, secs, span, coresPeak)
    }
  }
}

export interface UsageRecorder {
  tick: (at: number, keep: number) => void
  record: (at: number, readings: UsageReading[], ms?: number) => void
  close: () => Promise<void>
  read: (range: UsageRange, id?: string, machine?: string) => Promise<UsageHistory>
}

export function createUsageHistory({ dir, now = Date.now }: { dir: string, now?: () => number }): UsageRecorder {
  const pending = new Map<number, Machines>()
  let days = 0, warned = false, fullDay = '', pruned = ''
  const warn = (e: unknown) => {
    if (!warned) console.warn(`[pm] usage history: ${(e as Error).message}`)
    warned = true
  }
  // Reads and writes run in order. The sampler waits for neither.
  let queue = Promise.resolve()
  function enqueue<T>(fn: () => Promise<T>) {
    const run = queue.then(fn)
    queue = run.then(() => {}, warn)
    return run
  }
  async function append(t: number, machines: Machines) {
    const day = dayOf(t), file = path.join(dir, `${day}.jsonl`)
    if (fullDay === day) return
    // The newline first: a line torn by a crash never joins the next.
    const text = `\n${JSON.stringify(entryOf(t, machines))}`
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const size = await fs.stat(file).then(s => s.size, (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return 0
      throw e
    })
    if (size + Buffer.byteLength(text) > DAY_FILE_MAX) {
      fullDay = day
      return console.warn(`[pm] usage history: ${day}.jsonl is full, the rest of that day is not saved`)
    }
    await fs.appendFile(file, text, { mode: 0o600 })
  }
  async function prune(before: number) {
    const names = await fs.readdir(dir).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return []
      throw e
    })
    for (const name of names) {
      const day = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name)?.[1]
      if (day && Date.parse(day) + DAY <= before && dayOf(Date.parse(day)) === day) await fs.rm(path.join(dir, name), { force: true })
    }
  }
  function write(before: number) {
    for (const [t, machines] of pending) {
      if (t >= before) continue
      pending.delete(t)
      void enqueue(() => append(t, machines))
    }
  }
  function tick(at: number, keep: number) {
    try {
      days = keep
      if (!days) pending.clear()
      write(start(at))
      const state = `${dayOf(at)} ${days}`
      if (state === pruned) return
      pruned = state
      void enqueue(() => prune(at - (keep || USAGE_HISTORY_MAX_DAYS) * DAY))
    }
    catch (e) { warn(e) }
  }
  function record(at: number, readings: UsageReading[], ms?: number) {
    if (!days) return
    try {
      // Sum a task's lines before peaks. One unknown time rules out CPU for that look.
      const look = new Map<string, Map<string, { mb: number, secs?: number }>>()
      for (const { id, machine, mb, secs } of readings) {
        const ids = inner(look, machine), sum = ids.get(id) ?? { mb: 0, secs: 0 }
        sum.mb += mb
        sum.secs = sum.secs === undefined || secs === undefined ? undefined : sum.secs + secs
        ids.set(id, sum)
      }
      for (const [machine, ids] of look) for (const [id, { mb, secs }] of ids) {
        if (!mb) continue
        const span = ms && ms > 0 && secs !== undefined ? ms / 1000 : 0
        add(inner(inner(pending, start(at)), machine), id, mb, mb, 1, span ? secs! : 0, span, span ? secs! / span : 0)
      }
    }
    catch (e) { warn(e) }
  }
  async function close() {
    write(Infinity)
    await queue
  }
  async function read(range: UsageRange, id?: string, machine?: string): Promise<UsageHistory> {
    const { ms, step } = USAGE_RANGES[range], to = now(), from = to - ms
    const top: UsageTop[] = [], points: UsageHistory['points'] = []
    if (!days) return { from, to, step, top, points }
    const since = Math.max(from, to - days * DAY)
    // Snapshot what isn't queued for disk yet.
    const unsaved = [...pending].map(([t, machines]) => entryOf(t, machines))
    return enqueue(async () => {
      const total: Machines = new Map(), intervals = new Map<number, Sum>()
      for (let at = Math.floor(since / DAY) * DAY; at <= to; at += DAY) {
        const file = path.join(dir, `${dayOf(at)}.jsonl`)
        intervals.clear()
        const text = await fs.readFile(file, 'utf8').catch(() => '')
        for (const line of text.split('\n')) {
          if (!line) continue
          try { merge(total, JSON.parse(line), since, to, intervals, id, machine) }
          catch { /* torn or damaged */ }
        }
        for (const e of unsaved) if (e.t >= at && e.t < at + DAY) merge(total, e, since, to, intervals, id, machine)
        if (!intervals.size) continue
        // Each UTC day starts a step. A missed interval, or CPU that starts or stops being read, also ends a run.
        let first = 0, end = 0
        for (const t of [...intervals.keys()].sort((a, b) => a - b)) {
          const s = intervals.get(t)!
          if (t !== end || t % step === 0 || !s.span !== !intervals.get(first)!.span) {
            if (end) points.push({ at: first, to: end, ...figures(intervals.get(first)!) })
            first = t
          }
          else add(intervals, first, s.mb, s.peak, s.n, s.secs, s.span, s.coresPeak)
          end = t + USAGE_INTERVAL
        }
        points.push({ at: first, to: end, ...figures(intervals.get(first)!) })
      }
      for (const [machine, ids] of total) for (const [id, s] of ids) top.push({
        id, machine, ...(/-\d+$/.test(id) ? { task: true as const } : {}),
        ...figures(s), ...(s.span ? { cpuHours: s.secs / 3600 } : {}),
      })
      top.sort((a, b) => b.mbPeak - a.mbPeak || a.id.localeCompare(b.id, 'en', { numeric: true }) || a.machine.localeCompare(b.machine))
      return { from, to, step, top, points }
    })
  }
  return { tick, record, close, read }
}

let shared: UsageRecorder | undefined
export const usageHistory = () => (shared ??= createUsageHistory({ dir: path.join(DATA_DIR, 'usage-history') }))
