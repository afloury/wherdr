import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { DISABLE, INSTALL, JOURNAL, READ, SESSION_ALLOWED, type Journal } from '../server/utils/sessionCleanup/journal'
import { harnessFiles } from '../server/utils/sessionCleanup/harness'
import { wrapperFiles } from '../server/utils/sessionCleanup/wrappers'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'session home ')))
  dirs.push(home)
  const root = join(home, '.cache/wherdr/session-cleanup')
  const generation = randomUUID()
  const env = { HOME: home, PATH: process.env.PATH!, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const sh = (script: string, args: string[] = [], input?: string) => execFileSync('/bin/sh', ['-c', script, 'sh', ...args], { encoding: 'utf8', cwd: home, env, input })
  const install = (version = generation) => sh(INSTALL, [], JSON.stringify({ files: { ...wrapperFiles, ...harnessFiles, 'journal.cjs': JOURNAL }, generation: version }))
  const list = (): Journal => JSON.parse(sh(READ, [generation, 'list']))
  return { home, root, generation, env, sh, install, list }
}

// Checkouts are recorded on Linux only.
it.runIf(process.platform === 'linux')('ships executable helpers, retains ownership on reinstall, and retires only the named receipt', () => {
  const { home, root, generation, sh, install, list } = fixture()
  install()
  const owner = sh(`node "$1/launch.mjs" "$2" claude '' '' demo`, [root, String(process.pid)])
  expect(owner).toMatch(/^[a-f0-9-]{36}$/)
  dirs.push(`/tmp/wherdr-${owner}`)
  const folder = join(root, 'owners', owner)
  sh(`export PATH="$1/bin:$PATH" WHERDR_SESSION_OWNER="$2"
    git init -q -b main repo && git -C repo -c user.name=Demo -c user.email=user@example.com commit -qm init --allow-empty &&
    git -C repo worktree add -q -b topic ../side`, [root, owner])
  const before = list()
  expect(before.rows).toMatchObject([{ alive: true, ended: false, owner: { id: owner }, trees: [{ path: join(home, 'side'), branch: 'topic' }] }])
  const tree = before.rows[0]!.trees[0]!
  writeFileSync(join(folder, 'ended'), owner, { mode: 0o600 })
  install()
  expect(list().rows[0]).toMatchObject({ ended: true, trees: [tree] })
  sh(READ, [generation, 'clear', owner, tree.id])
  expect(list().rows[0]?.trees).toEqual([])
  expect(JSON.parse(readFileSync(join(folder, `cleared-${tree.id}.json`), 'utf8'))).toEqual(tree)
  sh(READ, [generation, 'temps', owner])
  sh(READ, [generation, 'done', owner])
  expect(list().rows).toEqual([])
  const gate = `whr_owner=$1 whr_generation=$2\n${SESSION_ALLOWED}\nif session_allowed; then echo yes; else echo no; fi`
  const ago = (seconds: number) => new Date(Date.now() - seconds * 1000)
  utimesSync(join(root, 'enabled'), ago(60), ago(60))
  expect(sh(gate, [owner, generation]).trim()).toBe('yes')
  utimesSync(join(root, 'enabled'), ago(95), ago(95))
  expect(sh(gate, [owner, generation]).trim()).toBe('no')
  const done = join(folder, 'done')
  utimesSync(done, ago(29 * 86400), ago(29 * 86400))
  expect(list().rows).toEqual([])
  expect(JSON.parse(readFileSync(join(folder, `cleared-${tree.id}.json`), 'utf8'))).toEqual(tree)
  utimesSync(done, ago(31 * 86400), ago(31 * 86400))
  expect(list().rows).toEqual([])
  expect(existsSync(join(folder, 'owner.json'))).toBe(false)
  expect(existsSync(join(folder, `cleared-${tree.id}.json`))).toBe(false)
  expect(existsSync(join(home, 'side', '.git'))).toBe(true)
  sh(DISABLE, [generation])
  expect(existsSync(join(root, 'enabled'))).toBe(false)
  expect(sh(`node "$1/launch.mjs" "$2" claude '' '' demo`, [root, String(process.pid)])).toBe('')
})

it('keeps one damaged record from stopping the other sessions', () => {
  const { root, generation, sh, install, list } = fixture()
  install()
  const [good, badTree, badOwner, badEnd] = ['a', 'b', 'c', 'd'].map(session => {
    const owner = sh(`node "$1/launch.mjs" "$2" claude '' '' "$3"`, [root, String(process.pid), session])
    dirs.push(`/tmp/wherdr-${owner}`)
    return owner
  }) as [string, string, string, string]
  const receipt = (owner: string, path: string) => {
    const id = randomUUID()
    writeFileSync(join(root, 'owners', owner, `tree-${id}.json`), JSON.stringify({ id, owner, repo: '/repo', path, branch: 'topic', identity: '1:2:3:4' }), { mode: 0o600 })
    return id
  }
  receipt(good, '/side')
  const valid = receipt(badTree, '/other')
  receipt(badTree, '/with\ttab')
  writeFileSync(join(root, 'owners', badOwner, 'owner.json'), '{', { mode: 0o600 })
  receipt(badEnd, '/third')
  symlinkSync('/dev/null', join(root, 'owners', badEnd, 'ended'))
  const { rows } = list()
  expect(rows).toHaveLength(3)
  const found = rows.find(r => r.owner.id === good)!
  expect(found.trees).toMatchObject([{ path: '/side' }])
  expect(found.unreadable).toBeUndefined()
  // Still listed, for its conversation, with nothing that may be removed.
  expect(rows.find(r => r.owner.id === badTree)).toMatchObject({ trees: [], unreadable: true, owner: { session: 'b' } })
  expect(rows.find(r => r.owner.id === badEnd)).toMatchObject({ alive: true, ended: false, trees: [], unreadable: true })
  expect(() => sh(READ, [generation, 'clear', badTree, valid])).toThrow()
})

it('retires a finished owner immediately when there is no resume notice', () => {
  const { root, generation, sh, install } = fixture()
  install()
  const owner = sh(`node "$1/launch.mjs" "$2" claude '' '' demo`, [root, String(process.pid)])
  dirs.push(`/tmp/wherdr-${owner}`)
  const folder = join(root, 'owners', owner)
  rmSync(join(folder, 'scratch'), { recursive: true })
  sh(READ, [generation, 'temps', owner])
  sh(READ, [generation, 'done', owner])
  expect(existsSync(folder)).toBe(false)
})

it('expires only journal metadata from older generations without following links', () => {
  const { home, root, sh, install, list } = fixture()
  install(randomUUID())
  const owner = sh(`node "$1/launch.mjs" "$2" claude '' '' demo`, [root, String(process.pid)])
  dirs.push(`/tmp/wherdr-${owner}`)
  const folder = join(root, 'owners', owner)
  const path = join(home, 'checkout')
  mkdirSync(path)
  writeFileSync(join(path, 'work'), 'keep')
  const id = randomUUID()
  const receipt = join(folder, `tree-${id}.json`)
  writeFileSync(receipt, JSON.stringify({ id, owner, path, repo: home, identity: '1:2:3:4', branch: 'topic' }), { mode: 0o600 })
  writeFileSync(join(folder, 'scratch', 'work'), 'keep')
  writeFileSync(join(folder, 'notes'), 'keep')
  symlinkSync(join(path, 'work'), join(folder, 'ended'))
  const linked = randomUUID()
  symlinkSync(path, join(root, 'owners', linked))
  const outside = join(path, 'owner.json')
  writeFileSync(outside, JSON.stringify({ ...JSON.parse(readFileSync(join(folder, 'owner.json'), 'utf8')), id: linked }))
  utimesSync(outside, new Date(0), new Date(0))
  utimesSync(join(folder, 'owner.json'), new Date(0), new Date(0))
  install()
  expect(list().rows).toEqual([])
  expect(existsSync(receipt)).toBe(false)
  expect(existsSync(outside)).toBe(true)
  expect(existsSync(join(folder, 'owner.json'))).toBe(false)
  for (const file of [join(folder, 'notes'), join(folder, 'scratch', 'work'), join(folder, 'ended'), join(path, 'work')])
    expect(readFileSync(file, 'utf8')).toBe('keep')
})

it('retires pre-existing done records without cleared checkouts even in a previous generation', () => {
  const { root, sh, install, list } = fixture()
  install(randomUUID())
  const owner = sh(`node "$1/launch.mjs" "$2" claude '' '' demo`, [root, String(process.pid)])
  dirs.push(`/tmp/wherdr-${owner}`)
  const folder = join(root, 'owners', owner)
  writeFileSync(join(folder, 'temps'), owner, { mode: 0o600 })
  writeFileSync(join(folder, 'done'), owner, { mode: 0o600 })
  install()
  expect(list().rows).toEqual([])
  expect(existsSync(join(folder, 'owner.json'))).toBe(false)
  expect(existsSync(join(folder, 'scratch'))).toBe(true)
})

it('does not reopen completed owner records while their notice is retained', () => {
  const { root, generation, list, install } = fixture()
  install()
  const id = randomUUID()
  const folder = join(root, 'owners', id)
  mkdirSync(folder)
  writeFileSync(join(folder, 'done'), id, { mode: 0o600 })
  writeFileSync(join(folder, 'owner.json'), 'invalid JSON')
  writeFileSync(join(folder, `cleared-${randomUUID()}.json`), JSON.stringify({ owner: id, generation }))
  expect(list().rows).toEqual([])
})

it('does not write helpers through a linked cache root', () => {
  const { home, env } = fixture()
  symlinkSync(home, join(home, '.cache'))
  const result = spawnSync('/bin/sh', ['-c', INSTALL], { cwd: home, env, input: JSON.stringify({ files: { 'journal.cjs': JOURNAL }, generation: randomUUID() }) })
  expect(result.status).not.toBe(0)
  expect(existsSync(join(home, 'wherdr/session-cleanup/journal.cjs'))).toBe(false)
})
