import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { Checkout } from '../server/utils/sessionCleanup/records'
import { wrapperFiles } from '../server/utils/sessionCleanup/wrappers'

let home: string, root: string, repo: string, owner: string, generation: string, env: NodeJS.ProcessEnv
function makeOwner(parent?: string) {
  const id = randomUUID()
  const folder = join(root, 'owners', id)
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  fs.writeFileSync(join(folder, 'owner.json'), JSON.stringify({ id, generation, parent }))
  return id
}
function receipts(id = owner): Checkout[] {
  const dir = join(root, 'owners', id)
  return fs.readdirSync(dir).filter(name => /^tree-.*\.json$/.test(name))
    .map(name => JSON.parse(fs.readFileSync(join(dir, name), 'utf8')))
}
function run(command: string, ...args: string[]) {
  const result = spawnSync(command, args, { cwd: repo, env, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr || String(result.error))
  return result.stdout
}
// Only Linux can prove that a checkout was never replaced: elsewhere none is recorded.
const linux = it.runIf(process.platform === 'linux')
function executable(name: string, body: string) {
  fs.writeFileSync(join(home, 'tools', name), '#!/bin/sh\nset -e\n' + body, { mode: 0o700 })
}

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'worktree receipts-')))
  repo = join(home, 'repo')
  root = join(home, '.cache/wherdr/session-cleanup')
  fs.mkdirSync(repo)
  fs.mkdirSync(join(home, 'tools'))
  fs.mkdirSync(join(root, 'bin'), { recursive: true, mode: 0o700 })
  for (const [name, content] of Object.entries(wrapperFiles)) fs.writeFileSync(join(root, name), content, { mode: 0o700 })
  generation = randomUUID()
  fs.writeFileSync(join(root, 'enabled'), generation + '\n')
  owner = makeOwner()
  env = {
    HOME: home, TMPDIR: home, PATH: `${root}/bin:${home}/tools:${process.env.PATH}`,
    WHERDR_SESSION_OWNER: owner, GIT_CONFIG_NOSYSTEM: '1', npm_config_offline: 'true',
  }
  run('git', 'init', '-q', '-b', 'main')
  run('git', '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'init')
})
afterEach(() => fs.rmSync(home, { recursive: true, force: true }))

linux('records the exact directory and Git registration for a successful add', () => {
  const path = join(home, 'checkout with spaces')
  run('git', '-C', home, '-C', 'repo', 'worktree', 'add', '-q', '-b', 'feature/a', '../checkout with spaces')
  const admin = run('git', '-C', path, 'rev-parse', '--absolute-git-dir').trimEnd()
  const identity = [path, admin].flatMap(dir => {
    const { dev, ino } = fs.statSync(dir, { bigint: true })
    return [dev, ino]
  }).join(':')
  expect(receipts()).toEqual([{ id: expect.any(String), owner, repo, path, branch: 'feature/a', identity }])
})

linux('records a checkout made through a linked parent at its real path', () => {
  const real = join(home, 'real')
  fs.mkdirSync(real)
  fs.symlinkSync(real, join(home, 'alias'))
  env.TMPDIR = join(home, 'alias')
  executable('create', 'git worktree add -q -b in-temp "$TMPDIR/new/side"')
  run('create')
  expect(receipts()).toEqual([expect.objectContaining({ path: join(real, 'new/side'), branch: 'in-temp' })])
})

linux('records each of two checkouts with the same folder name, and names Git has to change', () => {
  run('git', 'worktree', 'add', '-qd', '../one/side')
  run('git', 'worktree', 'add', '-qd', '../two/side')
  run('git', 'worktree', 'add', '-qd', '../~a..b é.lock')
  expect(receipts().map(r => r.path).sort()).toEqual([join(home, 'one/side'), join(home, 'two/side'), join(home, '~a..b é.lock')].sort())
})

it.each(['before', 'during'])('records nothing when a hook puts a checkout made %s the command in its place', when => {
  const create = `"${run('sh', '-c', 'PATH=${PATH#*:}; command -v git').trim()}" -C "${repo}" worktree add -q -b other "${home}/old/side"`
  const before = when === 'before'
  const hook = `#!/bin/sh
[ "$PWD" = "${home}/side" ] || exit 0
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
${before ? '' : create}
mv "${home}/side" "${home}/aside" && mv "${home}/old/side" "${home}/side"\n`
  if (before) execFileSync('sh', ['-c', create], { env: { ...env, WHERDR_SESSION_OWNER: '' } })
  fs.writeFileSync(join(repo, '.git/hooks/post-checkout'), hook, { mode: 0o700 })
  run('git', 'worktree', 'add', '-q', '-b', 'mine', '../side')
  expect(run('git', '-C', '../side', 'branch', '--show-current').trim()).toBe('other')
  expect(fs.existsSync(join(home, 'aside'))).toBe(true)
  expect(receipts()).toEqual([])
})

it.each([
  ['on the same branch', 'mine', 'git worktree remove ../side'],
  // With another checkout Git keeps its registrations folder; without, it makes a new one.
  ['on another branch', 'other', 'git worktree add -qd ../kept && git worktree remove ../side'],
  ['after moving it', 'other', 'git worktree move ../side ../aside'],
  ['with all registrations moved aside', 'other', 'mv ../side ../aside && mv .git/worktrees .git/worktrees-old'],
])('records nothing when another process replaces the checkout while a hook waits: %s', async (_, branch, clear) => {
  run('git', 'branch', 'other')
  run('mkfifo', join(home, 'ready'), join(home, 'go'))
  fs.writeFileSync(join(repo, '.git/hooks/post-checkout'), `#!/bin/sh
[ -n "$WHERDR_SESSION_OWNER" ] || exit 0
echo > "${home}/ready"; read -r _ < "${home}/go"\n`, { mode: 0o700 })
  const child = spawn('git', ['worktree', 'add', '-q', '-b', 'mine', '../side'], { cwd: repo, env })
  const closed = once(child, 'close')
  run('cat', join(home, 'ready'))
  const outside = { ...env, WHERDR_SESSION_OWNER: '' }
  execFileSync('sh', ['-ec', `${clear}\ngit worktree add -q ../side ${branch}`], { cwd: repo, env: outside })
  fs.writeFileSync(join(home, 'go'), '\n')
  expect(await closed).toEqual([0, null])
  expect(receipts()).toEqual([])
  expect(run('git', 'worktree', 'list')).toContain(`/side `)
  expect(fs.readdirSync(join(root, 'owners', owner))).toEqual(['owner.json'])
})

// No hook: Git has ended and released its lock, and the record is not written yet.
it.each(['mine', 'other'])('records nothing when another process replaces the checkout right after Git ends, on branch %s', async branch => {
  const real = run('sh', '-c', 'PATH=${PATH#*:}; command -v git').trim()
  run('git', 'branch', 'other')
  run('mkfifo', join(home, 'ready'), join(home, 'go'))
  executable('git', `"${real}" "$@"
case "$WHERDR_SESSION_OWNER:$*" in ?*:'worktree add '*) echo > "${home}/ready"; read -r _ < "${home}/go";; esac\n`)
  const child = spawn('git', ['worktree', 'add', '-q', '-b', 'mine', '../side'], { cwd: repo, env })
  const closed = once(child, 'close')
  run('cat', join(home, 'ready'))
  execFileSync('sh', ['-ec', `"${real}" worktree remove ../side\n"${real}" worktree add -q ../side ${branch}`], { cwd: repo, env: { ...env, WHERDR_SESSION_OWNER: '' } })
  fs.writeFileSync(join(home, 'go'), '\n')
  expect(await closed).toEqual([0, null])
  expect(receipts()).toEqual([])
  expect(run('git', '-C', '../side', 'branch', '--show-current').trim()).toBe(branch)
  expect(fs.existsSync(join(repo, '.git/worktrees/side/wherdr-owner'))).toBe(false)
})

linux('records a checkout whose hook leaves it in place', () => {
  fs.writeFileSync(join(repo, '.git/hooks/post-checkout'), '#!/bin/sh\necho installed > "$PWD/.installed"\n', { mode: 0o700 })
  run('git', 'worktree', 'add', '-qd', '../side')
  expect(receipts()).toEqual([expect.objectContaining({ path: join(home, 'side') })])
})

it('records nothing where a replacement cannot be told, not even without a hook', () => {
  const file = join(root, 'record.cjs')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace("process.platform !== 'linux'", 'true'))
  run('git', 'worktree', 'add', '-qd', '../plain')
  expect(fs.existsSync(join(home, 'plain/.git'))).toBe(true)
  expect(receipts()).toEqual([])
  expect(fs.existsSync(join(repo, '.git/worktrees/plain/wherdr-owner'))).toBe(false)
})

linux.each(['tab\there', 'escape\u001b'])('does not record a folder name the journal cannot hold: %j', name => {
  run('git', 'worktree', 'add', '-qd', `../${name}`)
  expect(fs.existsSync(join(home, name))).toBe(true)
  const result = spawnSync('git', ['worktree', 'add', '-qd', 'inside'], { cwd: join(home, name), env })
  expect(result.status).toBe(0)
  expect(receipts()).toEqual([])
  run('git', 'worktree', 'add', '-qd', '../plain')
  expect(receipts()).toHaveLength(1)
})

linux('attributes scripts and npm lifecycle hooks to their own inherited session or subagent', () => {
  executable('create', 'git worktree add -qd ../script HEAD')
  run('create')
  const child = makeOwner(owner)
  env.WHERDR_SESSION_OWNER = child
  fs.writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { pretest: 'git worktree add -q -b hook ../hook', test: 'exit 0' } }))
  run('npm', 'test', '--silent')
  expect(receipts()).toEqual([expect.objectContaining({ path: join(home, 'script'), branch: '', owner })])
  expect(receipts(child)).toEqual([expect.objectContaining({ path: join(home, 'hook'), branch: 'hook', owner: child })])
})

it('does not adopt existing directories, failed adds or stale, disabled or ended owners', () => {
  fs.mkdirSync(join(home, 'existing'))
  run('git', 'worktree', 'add', '-d', '../existing')
  expect(spawnSync('git', ['worktree', 'add', '../failed', 'missing-ref'], { cwd: repo, env }).status).not.toBe(0)
  const flag = join(root, 'enabled')
  fs.utimesSync(flag, 1, 1)
  run('git', 'worktree', 'add', '-d', '../expired')
  fs.unlinkSync(flag)
  run('git', 'worktree', 'add', '-d', '../off')
  fs.writeFileSync(flag, randomUUID() + '\n')
  run('git', 'worktree', 'add', '-d', '../previous')
  fs.writeFileSync(flag, generation + '\n')
  fs.writeFileSync(join(root, 'owners', owner, 'ended'), owner)
  run('git', 'worktree', 'add', '-d', '../ended')
  expect(receipts()).toEqual([])
})

it('preserves Git stdin, stdout, stderr and exit status on ordinary and intercepted commands', () => {
  executable('git', 'cat; printf "error:%s" "$*" >&2; exit 39')
  for (const args of [['status'], ['worktree', 'add', '../new']]) {
    const result = spawnSync('git', args, { cwd: repo, env, input: 'abc\0def' })
    expect(result.stdout).toEqual(Buffer.from('abc\0def'))
    expect(result.stderr.toString()).toBe('error:' + args.join(' '))
    expect(result.status).toBe(39)
  }
  expect(receipts()).toEqual([])
})

it('forwards termination to an intercepted command and exits by the same signal', async () => {
  executable('git', 'case "$1" in -C) exit 1;; esac\necho ready; exec cat')
  const child = spawn('git', ['worktree', 'add', '../new'], { cwd: repo, env })
  const closed = once(child, 'close')
  await once(child.stdout, 'data')
  child.kill('SIGTERM')
  expect(await closed).toEqual([null, 'SIGTERM'])
})

it('still creates a checkout silently with a broken recorder', () => {
  fs.writeFileSync(join(root, 'record.cjs'), 'throw Error("recorder offline")')
  const result = spawnSync('git', ['worktree', 'add', '-qd', '../new'], { cwd: repo, env, encoding: 'utf8' })
  expect([result.status, result.stdout, result.stderr]).toEqual([0, '', ''])
  expect(run('git', '-C', '../new', 'rev-parse', 'HEAD')).toBe(run('git', 'rev-parse', 'HEAD'))
  expect(receipts()).toEqual([])
})

linux('records an OMP add only once when it delegates to Git', () => {
  executable('omp', 'exec git "$@"')
  run('omp', 'worktree', 'add', '-b', 'managed', '../managed')
  expect(receipts()).toEqual([expect.objectContaining({ path: join(home, 'managed'), branch: 'managed' })])
})

linux('binds Herdr creation to the returned workspace, preserving output and rejecting incomplete evidence', () => {
  executable('herdr', 'git worktree add -q -b "$4" "$6"; printf "%s\\n" "$REPLY_JSON"')
  for (const branch of ['linked', 'partial']) {
    const path = join(home, branch)
    const result = {
      type: 'worktree_created', workspace: { workspace_id: 'ws-1' },
      worktree: { path, branch, open_workspace_id: branch === 'linked' ? 'ws-1' : undefined,
        is_bare: false, is_detached: false, is_linked_worktree: true, is_prunable: false },
    }
    env.REPLY_JSON = JSON.stringify({ result })
    expect(run('herdr', 'worktree', 'create', '--branch', branch, '--path', path)).toBe(env.REPLY_JSON + '\n')
  }
  expect(receipts()).toEqual([expect.objectContaining({ workspace: 'ws-1', path: join(home, 'linked'), branch: 'linked' })])
})
