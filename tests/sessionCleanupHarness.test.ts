import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { harnessFiles } from '../server/utils/sessionCleanup/harness'
import { sessionOwner, withSessionOwner } from '../server/utils/sessionLaunch'
import { agentLine } from '../shared/pm/run'
import { ID, idArg } from '../shared/pm/programResume'
import { codexLine } from '../shared/codexLaunch'

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'whr-test-')))
  const root = join(home, '.cache/wherdr/session-cleanup')
  const owners = join(root, 'owners')
  mkdirSync(owners, { recursive: true, mode: 0o700 })
  // Keep even the short socket alias inside this test's disposable home.
  const isolate = (text: string) => text.replaceAll('/tmp/wherdr-', home + '/wherdr-')
  for (const [name, source] of Object.entries(harnessFiles)) writeFileSync(join(root, name), isolate(source))
  const enabled = join(root, 'enabled')
  const env = { HOME: home, PATH: `${home}:${dirname(process.execPath)}:/usr/bin:/bin`, HC_TERMINAL_ID: 'term-1', TMPDIR: '/task/tmp' }
  const run = (line: string) => execFileSync('/bin/sh', ['-c', isolate(line), 'sh', 'conversation'], { cwd: root, env, encoding: 'utf8' })
  return { home, root, owners, enabled, run, close: () => rmSync(home, { recursive: true, force: true }) }
}

it.each(['claude', 'codex'])('keeps the task and temp folder of a %s worker on resume, and records nothing while cleanup is off or stale', program => {
  const f = fixture()
  try {
    writeFileSync(join(f.home, program), `#!/bin/sh
printf '%s\\n' "$WHERDR_SESSION_OWNER" "$TMPDIR" "$PATH" "$@"`, { mode: 0o700 })
    const launch = sessionOwner({ task: 'CO-1', id: 'run-1' }, true)
    const line = idArg(agentLine(program, 'model', '/instructions', { id: ID, resume: true }, undefined, [], [], launch))
    expect(f.run(line).split('\n')[0]).toBe('')
    const generation = randomUUID()
    writeFileSync(f.enabled, generation + '\n')
    utimesSync(f.enabled, 1, 1)
    expect(f.run(line).split('\n')[0]).toBe('')
    expect(readdirSync(f.owners)).toEqual([])
    writeFileSync(f.enabled, generation + '\n')
    const [id, tmp, path, ...args] = f.run(line).split('\n')
    const dir = join(f.owners, id!)
    expect(args.at(-2)).toBe('conversation')
    expect(path?.split(':')[0]).toBe(join(f.root, 'bin'))
    expect(tmp).toBe('/task/tmp')
    expect(JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8'))).toMatchObject({
      generation, program, task: 'CO-1', run: 'run-1', terminal: 'term-1', session: 'conversation', id, resumes: true,
    })
  } finally { f.close() }
})

it('does not leak a Codex self-update session into its restart shell', () => {
  const f = fixture()
  try {
    writeFileSync(f.enabled, randomUUID() + '\n')
    writeFileSync(join(f.home, 'codex'), `#!/bin/sh
if [ "$1" = --version ]; then cat version 2>/dev/null; exit; fi
printf %s "$WHERDR_SESSION_OWNER" > version`, { mode: 0o700 })
    writeFileSync(join(f.home, 'hc'), '#!/bin/sh\nexit 0', { mode: 0o700 })
    writeFileSync(join(f.home, 'sh'), '#!/bin/sh\nprintf %s "shell:$WHERDR_SESSION_OWNER"', { mode: 0o700 })
    expect(f.run(codexLine([]))).toBe('shell:')
    expect(existsSync(join(f.owners, readFileSync(join(f.root, 'version'), 'utf8'), 'owner.json'))).toBe(true)
  } finally { f.close() }
})

it('keeps one omp record when a launched worker also loads the user extension', () => {
  const f = fixture()
  try {
    const launch = sessionOwner({ task: 'CO-2', id: 'run-2' })
    const line = agentLine('omp', 'model', '/instructions', undefined, undefined, [], [], launch)
    writeFileSync(join(f.home, 'omp'), '#!/bin/sh\nprintf "%s\\n" "$@"', { mode: 0o700 })
    expect(f.run(line).split('\n')[0]).toBe('--model') // off: the command as it is
    writeFileSync(f.enabled, randomUUID() + '\n')
    writeFileSync(join(f.home, 'omp'), `#!/bin/sh\nexec node exercise.mjs "$@"`, { mode: 0o700 })
    writeFileSync(join(f.root, 'exercise.mjs'), String.raw`const hooks = {}
const pi = { pi: { AgentRegistry: { global: () => ({}) } }, on(name, fn) { (hooks[name] ??= []).push(fn) } }
const ctx = { agent: { kind: 'main', id: 'Main' }, sessionManager: { getSessionId: () => 'board', getSessionFile: () => 'board.jsonl' } }
const file = process.argv[2].slice('--extension='.length)
for (const copy of ['', '?user']) (await import(file + copy)).default(pi)
for (const fn of hooks.session_start) fn({}, ctx)
const calls = hooks.tool_call.map(fn => fn({ toolName: 'bash', input: { command: 'true' } }, ctx)).filter(Boolean)
console.log(calls.length, calls[0].input.command.includes('TMPDIR'))
for (const fn of hooks.session_shutdown) fn({}, ctx)
`)
    expect(f.run(line)).toBe('1 false\n')
    const ids = readdirSync(f.owners)
    expect(ids).toHaveLength(1)
    const dir = join(f.owners, ids[0]!)
    expect(JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8'))).toMatchObject({
      task: 'CO-2', run: 'run-2', terminal: 'term-1', session: 'board',
    })
    expect(readFileSync(join(dir, 'ended'), 'utf8')).toBe(ids[0])
  } finally { f.close() }
})

it('gives a session outside the board its own temp folder', () => {
  const f = fixture()
  try {
    writeFileSync(f.enabled, randomUUID() + '\n')
    writeFileSync(join(f.home, 'claude'), '#!/bin/sh\nprintf "%s\\n" "$WHERDR_SESSION_OWNER" "$TMPDIR"', { mode: 0o700 })
    const [id, tmp] = f.run(withSessionOwner('claude', 'claude')).split('\n')
    expect(realpathSync(tmp!)).toBe(join(f.owners, id!, 'scratch'))
  } finally { f.close() }
})

it.each([
  ['a new Claude session', withSessionOwner('claude', 'claude'), undefined],
  ['Claude with arguments', withSessionOwner('claude', 'claude', { resumes: true }), true],
  ['a new Codex session', codexLine([]), undefined],
  ['the last Codex session', codexLine(['resume', '--last']), true],
])('records whether the conversation may be an earlier one: %s', (_, line, resumes) => {
  const f = fixture()
  try {
    writeFileSync(f.enabled, randomUUID() + '\n')
    for (const program of ['claude', 'codex', 'hc']) writeFileSync(join(f.home, program), '#!/bin/sh\nexit 0', { mode: 0o700 })
    f.run(line)
    const [id] = readdirSync(f.owners)
    const owner = JSON.parse(readFileSync(join(f.owners, id!, 'owner.json'), 'utf8'))
    expect(owner).toMatchObject({ id, session: id })
    expect(owner.resumes).toBe(resumes)
  } finally { f.close() }
})

it('isolates concurrent external OMP calls, ends only a returned child, and warns on resume', () => {
  const f = fixture()
  try {
    writeFileSync(f.enabled, randomUUID() + '\n')
    writeFileSync(join(f.root, 'exercise.mjs'), String.raw`import extension from './extension.mjs'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import assert from 'node:assert/strict'
const listeners = new Set(), notices = []
const registry = { get() {}, onChange(fn) { listeners.add(fn); return () => listeners.delete(fn) } }
const read = id => JSON.parse(fs.readFileSync('owners/' + id + '/owner.json'))
const ended = id => fs.existsSync('owners/' + id + '/ended')
function open(id) {
  const hooks = {}, file = id + '.jsonl'
  const ctx = { agent: { id, kind: id === 'Main' ? 'main' : 'sub' },
    sessionManager: { getSessionId: () => 'session-' + id, getSessionFile: () => file },
    ui: { notify: text => notices.push(text) } }
  extension({ pi: { AgentRegistry: { global: () => registry } }, on: (name, fn) => { hooks[name] = fn } })
  hooks.session_start({}, ctx)
  return {
    command() {
      return hooks.tool_call({ toolName: 'bash', input: { command: 'test -d "$TMPDIR" && printf %s "$WHERDR_SESSION_OWNER"' } }, ctx)?.input.command
    },
    close() { hooks.session_shutdown({}, ctx) },
    idle() { hooks.agent_end?.({}, ctx) },
    resume() { hooks.agent_start({}, ctx) },
    done() { for (const fn of listeners) fn({ type: 'status_changed', ref: { id, kind: 'sub', status: 'idle', sessionFile: file } }) },
  }
}
const execute = line => execFileSync('/bin/sh', ['-c', line], { encoding: 'utf8' })
const main = open('Main'), one = open('One'), two = open('Two')
const lines = [main, one, two].map(agent => agent.command())
const [root, a, b] = lines.map(execute)
assert.equal(read(root).terminal, undefined)
assert.equal(read(root).shell, 'term-1')
assert.equal(read(a).shell, 'term-1')
assert.equal(read(a).parent, root)
assert.equal(read(b).parent, root)
assert.notEqual(a, b)
main.idle(); one.done()
assert.equal(ended(root), false)
assert.equal(ended(a), true)
assert.equal(ended(b), false)
fs.writeFileSync('owners/' + a + '/cleared-aa.json', JSON.stringify({ owner: a, path: process.env.HOME + '/old tree', repo: '/repo', branch: 'topic' }))
one.resume()
assert.notEqual(execute(one.command()), a)
assert.match(notices[0], /cleared checkout .*old tree.*git -C '.*' worktree add .*'topic'/)
main.close()
assert.equal(ended(root), true)
fs.unlinkSync('enabled')
assert.equal(two.command(), undefined)
`)
    f.run('node exercise.mjs')
  } finally { f.close() }
})
