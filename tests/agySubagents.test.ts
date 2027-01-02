import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { agyProbe } from '../server/utils/agySubagents'

// Private SQLite files and synthetic host process observations.
const fixture = String.raw`
import datetime, json, os, re, sqlite3, sys, tempfile, time
from pathlib import Path
sandbox = tempfile.TemporaryDirectory()
home = Path(sandbox.name)
base = home / '.gemini/antigravity-cli'
(base / 'presence').mkdir(parents=True)
(base / 'conversations').mkdir()
root, child, leaf, other = [str(i)*8 + '-2222-4333-8444-555555555555' for i in range(1, 5)]
lock = str(base / 'presence' / (root + '.lock'))
held = True
def locked(i, path): return held and i == pid and str(path) == lock
pid = os.getpid()
start = 1700000000
def proc(at): return (1, time.ctime(at), 'agy')
procs = {pid: proc(start)}
opened = {lock}
def files(i): return opened if i == pid else set()
def tree(i): return {pid} if i == 1 else set()
p = {'pid': 1, 'root': root}
def db(path):
    c = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)
    c.row_factory = sqlite3.Row
    return c
index = sqlite3.connect(base / 'conversation_summaries.db', isolation_level=None)
index.execute('create table conversation_summaries(conversation_id text primary key, parent_conversation_id, agent_name, not_fully_idle, killed, raw_summary, title, last_modified_time)')
def var(n): return bytes([n]) if n < 128 else bytes([128 | (n & 127)]) + var(n >> 7)
def msg(t, b): return var(t * 8 + 2) + var(len(b)) + b
def ts(t, offset): return msg(t, b'\x08' + var(start + offset) + b'\x10' + var(123456789))
def add(id, parent, created=2, modified=None, busy=1, killed=0):
    summary = ts(3, modified) if modified is not None else b''
    summary += ts(7, created) if created is not None else b''
    changed = datetime.datetime.fromtimestamp(start + modified, datetime.timezone.utc).isoformat(' ') if modified is not None else '0001-01-01 00:00:00+00:00'
    index.execute('insert or replace into conversation_summaries values(?,?,?,?,?,?,?,?)', (id,parent,'Explorer',busy,killed,summary,'Read docs',changed))
add(root, '', busy=0)
child_db = base / 'conversations' / (child + '.db')
c = sqlite3.connect(child_db, isolation_level=None)
c.execute('create table gen_metadata(idx integer primary key, data blob)')
c.execute('insert into gen_metadata values(1,?)', (msg(1, msg(19, b'model-a')),))
`
function sample(code: string) {
  return JSON.parse(execFileSync('python3', ['-c', `${agyProbe}\n${fixture}\n${code}`], {
    env: { PATH: process.env.PATH, TZ: 'UTC', LC_ALL: 'C' }, encoding: 'utf8',
  }))
}

describe('Antigravity running children', () => {
  it('recovers after a reader restart without open child DBs and preserves idle ancestors only for nesting', () => {
    const [first, nested, finished] = sample(`
add(child, root)
add(leaf, child, 3)
add(other, 'unrelated')
first = agy(p)['agents']
add(child, root, busy=0)
nested = agy(p)['agents']
add(leaf, child, killed=1)
print(json.dumps([first, nested, agy(p)['agents']]))`)
    expect(first).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: '22222222-2222-4333-8444-555555555555', name: 'Explorer', activity: 'Read docs', model: 'model-a', startedAt: 1700000002123, running: true }),
      expect.objectContaining({ parentId: '22222222-2222-4333-8444-555555555555', running: true }),
    ]))
    expect(first).toHaveLength(2)
    expect(nested).toEqual(expect.arrayContaining([expect.objectContaining({ running: false }), expect.objectContaining({ running: true })]))
    expect(finished).toEqual([])
  })

  it('filters crash ghosts, remembers a resumed DB after close, and forgets it on PID reuse', () => {
    expect(sample(`
add(child, root, -30, -10)
add(leaf, root, -30)
results = [agy(p)['agents']]
add(child, root, -30, 3)
results.append(agy(p)['agents'])
opened.add(str(child_db))
p['seen'] = agy(p)['seen']
opened.remove(str(child_db))
results.append([a['name'] for a in agy(p)['agents']])
procs[pid] = proc(start + 1)
results.append(agy(p)['agents'])
print(json.dumps(results))`)).toEqual([[], null, ['Explorer'], null])
  })

  it('does not infer creation from recent writes, missing timestamps or a same-second start', () => {
    expect(sample(`
results = []
for created in (None, 0):
    add(child, root, created, 2)
    results.append(agy(p)['agents'])
index.execute('update conversation_summaries set raw_summary = ? where conversation_id = ?', (bytes([58, 10, 8]), child))
results.append(agy(p)['agents'])
index.execute('delete from conversation_summaries where conversation_id = ?', (root,))
results.append(agy(p)['agents'])
print(json.dumps(results))`)).toEqual([null, null, null, null])
  })

  it('rejects a different root, detached owner or merely open lock file', () => {
    expect(sample(`
add(child, root)
results = [agy(dict(p, root=other)), agy(dict(p, pid=2))]
held = False
print(json.dumps(results + [agy(p)]))`)).toEqual([null, null, null])
  })
})
