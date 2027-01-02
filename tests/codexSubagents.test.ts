// The real Codex adapter run by python3 on a synthetic CODEX_HOME. The host's writer
// proof (locked) is given by the test.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { codexProbe } from '../server/utils/codexSubagents'

const HARNESS = `
import os, sys, re, json, time, sqlite3, datetime
from pathlib import Path
home = Path.home()
sys.platform = 'linux'
data = json.load(sys.stdin)
procs = {int(k): tuple(v) for k, v in data['procs'].items()}
def tree(pid): return set(data['tree'])
def files(pid): return set()
def locked(pid, path): return Path(path).stem in data['held'].get(str(pid), [])
def db(path):
    c = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)
    c.row_factory = sqlite3.Row
    return c
${codexProbe}
print(json.dumps(codex(data['p'])))
`

const SEED = `
import json, sqlite3, sys
home, data = sys.argv[1], json.load(sys.stdin)
s = sqlite3.connect(home + '/state_5.sqlite')
s.execute('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, name TEXT, archived INTEGER DEFAULT 0, model TEXT, agent_nickname TEXT, agent_path TEXT, agent_role TEXT, created_at_ms INTEGER)')
s.execute('CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT PRIMARY KEY, status TEXT)')
h = sqlite3.connect(home + '/thread_history_1.sqlite')
h.execute('CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, status TEXT, started_at INTEGER)')
h.execute('CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, item_type TEXT, item_json TEXT)')
for t in data['threads']:
    s.execute('INSERT INTO threads (id, rollout_path, cwd, name, model, agent_nickname, created_at_ms) VALUES (?,?,?,?,?,?,?)', (t['id'], home + '/' + t['id'] + '.jsonl', '/home/user/demo', t.get('name'), 'gpt-test', t['id'], 1000))
    if t.get('parent'):
        s.execute("INSERT INTO thread_spawn_edges VALUES (?,?,'open')", (t['parent'], t['id']))
    for n, (ordinal, status) in enumerate(t.get('turns', [])):
        turn = t['id'] + str(n)
        h.execute('INSERT INTO thread_turns VALUES (?,?,?,?,?)', (t['id'], turn, ordinal, status, 5))
        h.execute('INSERT INTO thread_items VALUES (?,?,?,?,?)', (t['id'], turn, ordinal, 'agentMessage', json.dumps({'text': 'reading\\n files'})))
s.commit()
h.commit()
`

interface Thread { id: string, parent?: string, name?: string, turns?: [number, string][] }
interface Holder { pid: number, threads: string[] }

let home: string
let running: ChildProcess[] = []

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'codex-subagents-')))
  mkdirSync(join(home, 'thread-writer-locks'))
})
afterEach(() => {
  for (const p of running) p.kill('SIGKILL')
  running = []
  rmSync(home, { recursive: true, force: true })
})

function seed(threads: Thread[]) {
  for (const t of threads) {
    writeFileSync(join(home, `${t.id}.jsonl`), JSON.stringify({ type: 'session_meta', payload: t.parent
      ? { id: t.id, parent_thread_id: t.parent, thread_source: 'subagent', subagent_history_start_ordinal: 17 }
      : { id: t.id, thread_source: 'user' } }) + '\n')
  }
  const run = spawnSync('python3', ['-c', SEED, home], { input: JSON.stringify({ threads }), encoding: 'utf8' })
  expect(run.stderr).toBe('')
}

/** A live codex process (its argv tells a shared server) and the threads it writes. */
function hold(threads: string[], ...args: string[]): Holder {
  const child = spawn('python3', ['-c', 'import sys; sys.stdin.read()', ...args], { stdio: ['pipe', 'ignore', 'inherit'] })
  running.push(child)
  for (const t of threads) writeFileSync(join(home, 'thread-writer-locks', `${t}.lock`), '')
  return { pid: child.pid!, threads }
}

function probe(terminal: Holder, others: Holder[] = [], p: { root?: string, title?: string } = {}) {
  const all = [terminal, ...others]
  const input = {
    procs: Object.fromEntries(all.map(h => [h.pid, [1, 'now', 'codex']])),
    tree: [terminal.pid],
    held: Object.fromEntries(all.map(h => [h.pid, h.threads])),
    p: { pid: terminal.pid, program: 'codex', cwd: '/home/user/demo', ...p },
  }
  const run = spawnSync('python3', ['-c', HARNESS], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CODEX_HOME: home } })
  expect(run.stderr).toBe('')
  return JSON.parse(run.stdout)
}

const child = (id: string, parent: string, ...turns: [number, string][]): Thread => ({ id, parent, turns })

describe('codex subagents', () => {
  it('lists running nested children, keeping a finished ancestor only for nesting', () => {
    seed([
      { id: 'root' },
      child('outer', 'root', [18, 'completed']),
      child('leaf', 'outer', [18, 'inProgress']),
      child('done', 'root', [18, 'completed']),
      // Only an inherited turn, before the child's own history starts.
      child('copied', 'root', [3, 'inProgress']),
    ])
    const terminal = hold(['root', 'outer', 'leaf', 'done', 'copied'])
    const result = probe(terminal)
    expect(result.root).toBe('root')
    expect(result.agents).toEqual([
      { id: 'leaf', parentId: 'outer', name: 'leaf', model: 'gpt-test', startedAt: 5000, running: true, activity: 'reading files' },
      { id: 'outer', name: 'outer', model: 'gpt-test', startedAt: 1000, running: false },
    ])
  })

  it('drops a child left inProgress without a writer after a crash and resume', () => {
    seed([{ id: 'root' }, child('stale', 'root', [18, 'inProgress'])])
    expect(probe(hold(['root']))).toEqual({ root: 'root', agents: [] })
  })

  it('follows the title of one TUI holding two roots after /new, ignoring a stale id', () => {
    seed([
      { id: 'old', name: 'Fix login' }, { id: 'new', name: 'Add search' },
      child('oldkid', 'old', [18, 'inProgress']), child('newkid', 'new', [18, 'inProgress']),
    ])
    const terminal = hold(['old', 'new', 'oldkid', 'newkid'])
    const ids = (title: string) => probe(terminal, [], { title, root: 'old' }).agents.map((a: { id: string }) => a.id)
    expect(ids('Fix login')).toEqual(['oldkid'])
    expect(ids('Add search')).toEqual(['newkid'])
    expect(probe(terminal, [], { root: 'old' })).toBeNull()
  })

  it('gives no count when a held running child cannot be read', () => {
    seed([{ id: 'root' }, child('kid', 'root', [18, 'inProgress'])])
    writeFileSync(join(home, 'kid.jsonl'), '{')
    expect(probe(hold(['root', 'kid']))).toBeNull()
  })

  it('binds a shared server thread only by a unique exact title or a reported id', () => {
    seed([
      { id: 'one', name: 'Fix login' }, { id: 'two', name: 'Twin' }, { id: 'three', name: 'Twin' },
      child('kid', 'one', [18, 'inProgress']),
    ])
    const server = hold(['one', 'two', 'three', 'kid'], 'app-server')
    const client = hold([])
    expect(probe(client, [server], { title: 'Fix login' }).agents.map((a: { id: string }) => a.id)).toEqual(['kid'])
    expect(probe(client, [server], { root: 'one' }).root).toBe('one')
    expect(probe(client, [server], { title: 'Twin' })).toBeNull()
    expect(probe(client, [server])).toBeNull()
  })

  it('never takes a thread another terminal writes', () => {
    seed([{ id: 'root', name: 'Fix login' }])
    const other = hold(['root'])
    expect(probe(hold([]), [other], { title: 'Fix login' })).toBeNull()
  })
})
