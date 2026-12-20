// OpenCode conversations (sst/opencode 1.19.6), read from the user's
// opencode.db: the `message` rows of a session (JSON `data`: role, model,
// error) and their `part` rows (JSON `data`: text, reasoning, tool…). The
// database is never written and gets no sidecars (see localOpencodeQuery).
// On another machine, OpenCode's own `opencode db` reads it (remoteOpencodeQuery),
// in pages that each stay well under the exec reply limit.
import type { ChatResponse, ModelInfo } from '../../shared/types'
import { excerpt, matchAt } from '../../shared/searchText'
import { HerdrError } from './herdr'
import { ompModelLabel } from './models'
import { type MachineFs, localFs } from './fsx'
import { opencodeQuery } from './opencodeSessions'
import { type DatabaseSyncCtor, isSqliteUnsupported } from './sqliteDb'
import { type PageOptions, type PageStep, hash12, pageSteps } from './stepPages'
import { clip } from './transcriptText'

// `pid`: the pane's OpenCode process, whose binary reads a remote database.
export interface OpencodeLoc { db: string, session: string, pid?: number }

type Json = Record<string, any>
interface Row { mid: string, mdata: string, pdata: string | null }
interface Doc { steps: PageStep[], size: number, gen: string, model: string | null }

const CACHE_ENTRIES = 8
// A remote stat stamp stands for the read only once it has held this long:
// with whole-second (or coarse) mtimes a write later in the same tick, at the
// same WAL size, leaves the stamp unchanged (as SETTLE_MS in transcripts.ts).
const SETTLE_MS = 1500
type Query = ReturnType<typeof opencodeQuery>

// Remote pages: rows up to PAGE_BYTES of data (the JSON reply escapes it, at
// most doubling it, under the 4 MiB exec limit). A part over ROW_BYTES keeps
// only what the view shows, each text cut one character past clip().
const PAGE_BYTES = 1536 * 1024
const PAGE_ROWS = 1000
const ROW_BYTES = 65536
const cut = (p: string) => `substr(json_extract(data, '${p}'), 1, 20001)`
const INPUT_KEYS = ['command', 'filePath', 'path', 'pattern', 'url', 'query', 'description', 'name']
const PART = `CASE WHEN length(CAST(data AS BLOB)) <= ${ROW_BYTES} THEN data ELSE json_set(
  json_remove(data, '$.text', '$.state.input', '$.state.output', '$.state.error', '$.state.title', '$.state.metadata'),
  '$.text', ${cut('$.text')}, '$.state.output', ${cut('$.state.output')}, '$.state.error', ${cut('$.state.error')}, '$.state.title', ${cut('$.state.title')},
  '$.state.input', json_object(${INPUT_KEYS.map(k => `'${k}', ${cut(`$.state.input.${k}`)}`).join(', ')},
    'questions', json_array(json_object('question', ${cut('$.state.input.questions[0].question')}))),
  '$.state.metadata', json_object('answers', json(json_extract(data, '$.state.metadata.answers')))) END`
const MESSAGE = `json_object('role', json_extract(data, '$.role'), 'modelID', json_extract(data, '$.modelID'),
  'providerID', json_extract(data, '$.providerID'), 'time', json_object('created', json_extract(data, '$.time.created')),
  'error', CASE WHEN json_extract(data, '$.error') IS NULL THEN NULL
    ELSE json_object('name', ${cut('$.error.name')}, 'data', json_object('message', ${cut('$.error.data.message')})) END)`
// One page after rowid `?`: `n` counts the rows left, so a whole last page ends the read.
const page = (cols: string, table: string) => `SELECT * FROM (SELECT *, sum(length(CAST(d AS BLOB))) OVER (ORDER BY r) AS acc,
  length(CAST(d AS BLOB)) AS len, count(*) OVER () AS n FROM (SELECT rowid AS r, ${cols} FROM ${table} WHERE session_id = ? AND rowid > ?))
  WHERE acc <= ${PAGE_BYTES} OR acc = len ORDER BY r LIMIT ${PAGE_ROWS}`
const MESSAGES = page(`id AS mid, time_created AS t, ${MESSAGE} AS d`, 'message')
const PARTS = page(`id AS pid, message_id AS mid, ${PART} AS d`, 'part')

async function pages<T extends { r: number, n: number }>(query: Query, sql: string, session: string): Promise<T[]> {
  const all: T[] = []
  for (let after = -1; ;) {
    const rows = await query<T>(sql, [session, after])
    all.push(...rows)
    if (!rows.length || rows.length >= rows[0]!.n) return all
    after = rows.at(-1)!.r
  }
}

// The rows of the local JOIN, in its order (message time and id, part id).
async function remoteRows(query: Query, session: string): Promise<Row[]> {
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  const msgs = await pages<{ r: number, n: number, mid: string, t: number, d: string }>(query, MESSAGES, session)
  const parts = await pages<{ r: number, n: number, pid: string, mid: string, d: string }>(query, PARTS, session)
  const byMsg = new Map<string, typeof parts>()
  for (const p of parts) byMsg.set(p.mid, [...byMsg.get(p.mid) || [], p])
  return msgs.sort((a, b) => a.t - b.t || cmp(a.mid, b.mid)).flatMap((m): Row[] => {
    const ps = (byMsg.get(m.mid) || []).sort((a, b) => cmp(a.pid, b.pid))
    return ps.length ? ps.map(p => ({ mid: m.mid, mdata: m.d, pdata: p.d })) : [{ mid: m.mid, mdata: m.d, pdata: null }]
  })
}
const parse = (s: string | null): Json => { try { const v = JSON.parse(s || ''); return v && typeof v === 'object' ? v : {} } catch { return {} } }
const str = (v: unknown) => (typeof v === 'string' ? v : '')
const iso = (t: unknown) => (typeof t === 'number' && Number.isFinite(t) ? new Date(t).toISOString() : null)
const firstLine = (s: string) => s.trim().split('\n')[0]!.slice(0, 300)

// What a tool call shows on its line: the command, OpenCode's own title (a
// path relative to the project, a description), the first question, a target.
export function opencodeToolSummary(tool: string, state: Json): string {
  const input: Json = state.input && typeof state.input === 'object' ? state.input : {}
  if (str(input.command).trim()) return firstLine(input.command)
  if (str(state.title).trim()) return firstLine(state.title)
  const question = Array.isArray(input.questions) ? str(input.questions[0]?.question) : ''
  if (question.trim()) return firstLine(question)
  for (const k of ['filePath', 'path', 'pattern', 'url', 'query', 'description', 'name']) if (str(input[k]).trim()) return firstLine(input[k])
  return tool
}

function toolOutput(tool: string, state: Json): { out?: string, error?: true } {
  if (state.status === 'error') return { out: clip(str(state.error) || 'Error'), error: true }
  if (state.status !== 'completed') return {}
  const answers = tool === 'question' && Array.isArray(state.metadata?.answers) ? state.metadata.answers : null
  const out = answers ? answers.map((a: unknown) => (Array.isArray(a) ? a.join(', ') : str(a))).join('\n') : str(state.output)
  return out ? { out: clip(out) } : {}
}

// One step per message, numbered from 1 in the session's order.
export function opencodeSteps(rows: Row[]): { steps: PageStep[], model: string | null } {
  const steps: PageStep[] = []
  let model: string | null = null
  let cur = null as { id: string, msg: Json, step: PageStep } | null
  const flush = (done: typeof cur) => {
    if (!done) return
    const { msg, step } = done
    const err = msg.role === 'assistant' && msg.error ? str(msg.error.data?.message) || str(msg.error.name) : ''
    if (err) step.items.push({ role: 'notice', name: 'error', text: clip(err), ts: iso(msg.time?.created), ref: `${step.idx}:e`, error: true })
    if (step.items.length) { step.fp = hash12(JSON.stringify(step.items)); steps.push(step) }
  }
  let n = 0
  for (const r of rows) {
    if (cur?.id !== r.mid) {
      flush(cur)
      const msg = parse(r.mdata)
      if (msg.role === 'assistant' && str(msg.modelID)) model = msg.providerID ? `${msg.providerID}/${msg.modelID}` : msg.modelID
      cur = { id: r.mid, msg, step: { idx: ++n, fp: '', items: [] } }
    }
    if (r.pdata == null) continue
    const { msg, step } = cur
    const part = parse(r.pdata)
    const ts = iso(part.time?.start ?? msg.time?.created)
    const ref = `${step.idx}:${step.items.length}`
    const last = step.items.at(-1)
    if (part.type === 'text' && !part.synthetic && !part.ignored && str(part.text).trim()) {
      const role = msg.role === 'user' ? 'user' : 'assistant'
      // A user message's text parts read as one message.
      if (role === 'user' && last?.role === 'user') last.text = clip(`${last.text}\n\n${part.text}`)
      else step.items.push({ role, text: clip(part.text), ts, ref })
    } else if (part.type === 'reasoning' && str(part.text).trim()) {
      const ms = Number(part.time?.end) - Number(part.time?.start)
      step.items.push({ role: 'thinking', text: clip(part.text), ts, ref, ...(Number.isFinite(ms) && ms >= 0 ? { ms } : {}) })
    } else if (part.type === 'tool') {
      const tool = str(part.tool) || 'Tool'
      const state: Json = part.state && typeof part.state === 'object' ? part.state : {}
      step.items.push({ role: 'tool', name: tool, text: clip(opencodeToolSummary(tool, state)), ts, ref, ...(str(part.callID) ? { toolId: part.callID } : {}), ...toolOutput(tool, state) })
    } else if (part.type === 'compaction') {
      step.items.push({ role: 'system', text: 'Conversation compacted', ts, ref })
    }
  }
  flush(cur)
  return { steps, model }
}

export function createOpencodeTranscripts({ fs = localFs, sqlite, now = Date.now }: {
  fs?: MachineFs
  now?: () => number
  // The DatabaseSync class (tests); `null` simulates a Node without node:sqlite.
  sqlite?: DatabaseSyncCtor | null
} = {}) {
  const docs = new Map<string, { stamp: string, seen: string, doc: Doc }>()
  const lastGood = new Map<string, string>()
  // Remote stat stamp of each database and when this server first saw it.
  const observed = new Map<string, { seen: string, at: number }>()
  function remember<T>(cache: Map<string, T>, key: string, value: T) {
    cache.delete(key)
    cache.set(key, value)
    if (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!)
  }

  // Every OpenCode writes to the same database: the session's own rows (their
  // count and last update, through OpenCode's indexes) say whether it moved.
  async function load(loc: OpencodeLoc): Promise<Doc | null> {
    const remote = fs !== localFs
    const query = opencodeQuery(fs, loc.db, loc.pid, sqlite)
    const key = `${loc.db}|${loc.session}`
    // Remotely, a database and WAL that have not moved since a read made
    // after their stamp settled spare starting OpenCode again.
    let seen = ''
    if (remote) {
      const st = await fs.statMany([loc.db, `${loc.db}-wal`]).catch(() => [])
      const stamp = st[0]?.isFile ? st.map(s => (s ? `${s.size}:${s.mtimeMs}` : '-')).join('|') : ''
      const hit = docs.get(key)
      if (stamp && hit?.seen === stamp) return hit.doc
      const first = observed.get(loc.db)
      if (first?.seen !== stamp) remember(observed, loc.db, { seen: stamp, at: now() })
      else if (stamp && now() - first.at >= SETTLE_MS) seen = stamp
    }
    const [head] = await query<{ s: number, m: string, p: string }>(`SELECT
      (SELECT count(*) FROM session WHERE id = ?) AS s,
      (SELECT count(*) || ':' || ifnull(max(time_updated), 0) FROM message WHERE session_id = ?) AS m,
      (SELECT count(*) || ':' || ifnull(max(time_updated), 0) FROM part WHERE session_id = ?) AS p`, [loc.session, loc.session, loc.session])
    if (!head?.s) { docs.delete(key); return null }
    const stamp = `${head.m}|${head.p}`
    const hit = docs.get(key)
    if (hit?.stamp === stamp) { hit.seen = seen; return hit.doc }
    // One statement: one consistent snapshot of the messages and their parts.
    const rows = remote ? await remoteRows(query, loc.session) : await query<Row>(`SELECT m.id AS mid, m.data AS mdata, p.data AS pdata FROM message m
      LEFT JOIN part p ON p.message_id = m.id WHERE m.session_id = ? ORDER BY m.time_created, m.id, p.id`, [loc.session])
    const { steps, model } = opencodeSteps(rows)
    const doc = { steps, size: steps.at(-1)?.idx ?? 0, gen: hash12(steps.map(s => s.fp).join('|')), model }
    remember(docs, key, { stamp, seen, doc })
    return doc
  }

  async function chat(loc: OpencodeLoc, opts: PageOptions = {}): Promise<ChatResponse> {
    const key = `${loc.db}|${loc.session}`
    try {
      const doc = await load(loc)
      if (!doc) return { available: false, reason: 'not_found' }
      const reply = { ...pageSteps(doc.steps, { file: loc.session, size: doc.size, gen: doc.gen }, opts), session: loc.session }
      if (opts.before == null && reply.token) remember(lastGood, key, reply.token)
      return reply
    } catch (e) {
      if (isSqliteUnsupported(e)) return { available: false, reason: 'unsupported' }
      // A busy or moving database: an unchanged client keeps its view.
      if (opts.before == null && opts.since && lastGood.get(key) === opts.since) {
        return { available: true, session: loc.session, file: loc.session, token: opts.since, unchanged: true }
      }
      throw new HerdrError('internal', 'Unable to read OpenCode conversation')
    }
  }

  async function search(loc: OpencodeLoc, text: string, deadline: number) {
    const doc = Date.now() < deadline ? await load(loc).catch(e => { if (isSqliteUnsupported(e)) return null; throw e }) : null
    const hits: { role: 'user' | 'assistant', text: string, excerpt: string, ts: string | null, offset: number }[] = []
    const steps = doc?.steps || []
    for (let i = steps.length - 1; i >= 0; i--) {
      if (Date.now() >= deadline) return { hits, limited: true, kind: 'opencode' }
      for (const item of steps[i]!.items) {
        if (item.role !== 'user' && item.role !== 'assistant') continue
        const at = matchAt(item.text || '', text)
        if (at < 0) continue
        hits.push({ role: item.role, text: item.text.slice(0, 180), excerpt: excerpt(item.text, at, 120, text), ts: item.ts ?? null, offset: steps[i]!.idx })
        if (hits.length === 8) return { hits, limited: i > 0, kind: 'opencode' }
      }
    }
    return { hits, limited: !doc && Date.now() >= deadline, kind: 'opencode' }
  }

  async function model(loc: OpencodeLoc): Promise<ModelInfo | null> {
    const doc = await load(loc).catch(() => null)
    return doc?.model ? { id: doc.model, label: ompModelLabel(doc.model) } : null
  }

  return { chat, search, model }
}
