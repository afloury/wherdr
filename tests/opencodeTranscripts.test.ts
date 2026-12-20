import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, expect, it } from 'vitest'
import { createOpencodeTranscripts } from '../server/utils/opencodeTranscripts'

// The `session`, `message` and `part` tables of OpenCode 1.19.6 (packages/core/src/session/sql.ts).
const DDL = `CREATE TABLE \`session\` (
  \`id\` text PRIMARY KEY, \`project_id\` text NOT NULL, \`workspace_id\` text, \`parent_id\` text,
  \`slug\` text NOT NULL, \`directory\` text NOT NULL, \`path\` text, \`title\` text NOT NULL, \`version\` text NOT NULL,
  \`agent\` text, \`model\` text, \`time_created\` integer NOT NULL, \`time_updated\` integer NOT NULL, \`time_archived\` integer
);
CREATE TABLE \`message\` (
  \`id\` text PRIMARY KEY, \`session_id\` text NOT NULL, \`time_created\` integer NOT NULL, \`time_updated\` integer NOT NULL, \`data\` text NOT NULL
);
CREATE TABLE \`part\` (
  \`id\` text PRIMARY KEY, \`message_id\` text NOT NULL, \`session_id\` text NOT NULL,
  \`time_created\` integer NOT NULL, \`time_updated\` integer NOT NULL, \`data\` text NOT NULL
);
CREATE INDEX \`message_session_time_created_id_idx\` ON \`message\` (\`session_id\`,\`time_created\`,\`id\`);
CREATE INDEX \`part_session_idx\` ON \`part\` (\`session_id\`);`

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wherdr-opencode-'))
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

const T = 1_800_000_000_000
const MODEL = { modelID: 'big-pickle', providerID: 'opencode' }
type Part = Record<string, unknown>
let seq = 0
function add(db: DatabaseSync, session: string, msg: Record<string, unknown>, parts: Part[]) {
  const at = T + 1000 * ++seq
  const mid = `msg_${String(seq).padStart(6, '0')}`
  db.prepare('INSERT INTO message VALUES (?, ?, ?, ?, ?)').run(mid, session, at, at, JSON.stringify({ ...msg, time: { created: at } }))
  parts.forEach((p, i) => db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)').run(`prt_${String(seq).padStart(6, '0')}${i}`, mid, session, at, at, JSON.stringify(p)))
}
const user = (text: string, extra: Part[] = []) => [{ role: 'user', agent: 'build', model: MODEL }, [{ type: 'text', text }, ...extra]] as const
const reply = (parts: Part[], extra = {}) => [{ role: 'assistant', ...MODEL, ...extra }, [{ type: 'step-start' }, ...parts, { type: 'step-finish', reason: 'stop' }]] as const

function fixture() {
  const dir = fs.mkdtempSync(path.join(tmp, 'db-'))
  const file = path.join(dir, 'opencode.db')
  const db = new DatabaseSync(file)
  db.exec(DDL)
  db.exec(`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
    VALUES ('ses_a', 'prj_1', 's', '/work/project', 'Read the note', '1.19.6', ${T}, ${T}), ('ses_other', 'prj_1', 's', '/work/project', 'Other', '1.19.6', ${T}, ${T})`)
  add(db, 'ses_other', ...user('Not this session'))
  add(db, 'ses_a', ...user('Read note.txt', [
    { type: 'text', text: 'Called the Read tool', synthetic: true },
    { type: 'file', mime: 'image/png', filename: 'shot.png', url: 'data:image/png;base64,AA==' },
  ]))
  add(db, 'ses_a', ...reply([
    { type: 'reasoning', text: 'Reading the file', time: { start: T, end: T + 1500 } },
    { type: 'tool', tool: 'read', callID: 'call_1', state: { status: 'completed', input: { filePath: '/work/project/note.txt' }, title: 'note.txt', output: '1: hello note' } },
    { type: 'tool', tool: 'bash', callID: 'call_2', state: { status: 'error', input: { command: 'cat missing.txt' }, error: 'No such file' } },
    { type: 'text', text: 'The note says hello.' },
  ]))
  add(db, 'ses_a', ...reply([
    { type: 'tool', tool: 'question', callID: 'call_3', state: { status: 'completed', input: { questions: [{ question: 'Which color do you prefer?', header: 'Color', options: [] }] }, metadata: { answers: [['Green']] } } },
  ], { error: { name: 'APIError', data: { message: 'Rate limited' } } }))
  db.close() // no sidecars left: read with immutable=1
  return { dir, file }
}
const texts = (r: { items?: { role: string, text?: string, out?: string }[] }) => r.items?.map(i => `${i.role}:${i.text}${i.out ? ` → ${i.out}` : ''}`)

it('reads a session, folds reasoning, pairs tool results, and creates no sidecars', async () => {
  const fx = fixture()
  const reader = createOpencodeTranscripts({ sqlite: DatabaseSync as never })
  const loc = { db: fx.file, session: 'ses_a' }
  const r = await reader.chat(loc)
  expect(texts(r)).toEqual([
    'user:Read note.txt', 'thinking:Reading the file', 'tool:note.txt → 1: hello note', 'tool:cat missing.txt → No such file',
    'assistant:The note says hello.', 'tool:Which color do you prefer? → Green', 'notice:Rate limited',
  ])
  expect(r.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: 'thinking', ms: 1500 }),
    expect.objectContaining({ role: 'tool', name: 'bash', error: true }),
  ]))
  expect(fs.readdirSync(fx.dir)).toEqual(['opencode.db'])
  expect(await reader.chat(loc, { since: r.token })).toMatchObject({ unchanged: true })
  expect(await reader.model(loc)).toEqual({ id: 'opencode/big-pickle', label: expect.any(String) })
  expect(await reader.chat({ ...loc, session: 'ses_none' })).toEqual({ available: false, reason: 'not_found' })
  expect(await reader.chat({ db: path.join(fx.dir, 'none.db'), session: 'ses_a' })).toEqual({ available: false, reason: 'not_found' })
  expect(await createOpencodeTranscripts({ sqlite: null }).chat(loc)).toEqual({ available: false, reason: 'unsupported' })
})

it('reads in place while OpenCode writes, pages a long session, and searches it', async () => {
  const fx = fixture()
  const reader = createOpencodeTranscripts({ sqlite: DatabaseSync as never })
  const loc = { db: fx.file, session: 'ses_a' }
  const first = await reader.chat(loc)
  // OpenCode holds the database open in WAL mode, its changes not checkpointed.
  const oc = new DatabaseSync(fx.file)
  try {
    oc.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
    for (let i = 0; i < 70; i++) {
      add(oc, 'ses_a', ...user(`Question ${i}`))
      add(oc, 'ses_a', ...reply([{ type: 'text', text: `Answer ${i}` }]))
    }
    const names = fs.readdirSync(fx.dir).sort()
    const live = await reader.chat(loc, { since: first.token })
    expect(texts(live)?.at(-1)).toBe('assistant:Answer 69')
    expect(live.start).toBeGreaterThan(0)
    expect(fs.readdirSync(fx.dir).sort()).toEqual(names)

    const older = await reader.chat(loc, { before: live.start, anchor: live.token })
    expect(older).toMatchObject({ older: true, start: 0 })
    expect(texts(older)?.[0]).toBe('user:Read note.txt')
    expect([...texts(older)!, ...texts(live)!]).toHaveLength(7 + 140)

    const found = await reader.search(loc, 'answer 3', Date.now() + 5000)
    expect(found.hits.map(h => h.text)).toEqual(['Answer 39', 'Answer 38', 'Answer 37', 'Answer 36', 'Answer 35', 'Answer 34', 'Answer 33', 'Answer 32'])
    expect(found.limited).toBe(true)
  } finally { oc.close() }
})

it('answers unsupported for an OpenCode on another machine', async () => {
  const { createTranscripts } = await import('../server/utils/transcripts')
  const remote = { ...(await import('../server/utils/fsx')).localFs }
  const reader = createTranscripts({ home: '/home/user', herdr: async () => ({}), fs: remote })
  expect(await reader.chat({ id: 'p1', agent: 'opencode', cwd: '/work/project' })).toEqual({ available: false, reason: 'unsupported' })
})
