import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CleanupItem } from '../shared/sessionCleanup'
import { removeCheckout } from '../server/utils/sessionCleanup/checkouts'
import type { CleanupContext } from '../server/utils/sessionCleanup/context'
import type { Checkout } from '../server/utils/sessionCleanup/records'
import { processRefusal } from '../server/utils/sessionCleanup/process'

vi.mock('../server/utils/sessionCleanup/process', () => ({ processRefusal: vi.fn() }))
const roots: string[] = []
afterEach(() => {
  vi.resetAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface Fixture {
  repo: string
  tree: string
  admin: string
  main: string
  ctx: CleanupContext
  receipt: Checkout
  git: (cwd: string, ...args: string[]) => string
  live: { OPEN: string, UPSTREAM: string, UPSTREAM_OPEN: string, MERGED: string, TIP: string, PUSHED: string, ALLOWED: string, WORKSPACES: string, PANES: string }
  commit: () => string
  remove: () => Promise<CleanupItem>
}

function fixture(ignored: string[] = []): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'checkout-')))
  roots.push(root)
  const repo = join(root, 'demo'), tree = join(root, 'side work'), bin = join(root, 'bin')
  mkdirSync(bin)
  const env = { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(root, 'init', '-b', 'main', repo)
  git(repo, 'config', 'user.email', 'user@example.com')
  git(repo, 'config', 'user.name', 'Example')
  writeFileSync(join(repo, '.gitignore'), ['.env*', '*.db', 'node_modules/', 'local/', ...ignored, ''].join('\n'))
  writeFileSync(join(repo, 'file'), 'base')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'base')
  git(repo, 'worktree', 'add', '-b', 'topic', tree)
  const main = git(repo, 'rev-parse', 'HEAD')
  const admin = git(tree, 'rev-parse', '--absolute-git-dir')
  const identity = [tree, admin].map(path => {
    const { dev, ino } = statSync(path, { bigint: true })
    return `${dev}:${ino}`
  }).join(':')
  const receipt: Checkout = { id: 'tree', owner: 'session', repo, path: tree, branch: 'topic', identity }
  writeFileSync(join(admin, 'wherdr-owner'), 'session:tree')
  // Only local Git operations are real. No network or live Herdr session.
  const actual = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  writeFileSync(join(bin, 'git'), `#!/bin/sh
case "$1" in
  remote) echo https://github.com/example/demo.git ;;
  ls-remote)
    [ -n "$TIP" ] || exit 1
    printf '%s\\trefs/heads/main\\n' "$TIP"
    if [ -n "$PUSHED" ]; then printf '%s\\trefs/heads/topic\\n' "$PUSHED"; fi ;;
  *) exec "$GIT_BIN" "$@" ;;
esac\n`, { mode: 0o755 })
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
case "$*" in
  'pr list --repo github.com/example/demo '*) printf '%s\\n' "$OPEN" ;;
  'pr list --repo github.com/upstream/demo '*) [ -n "$UPSTREAM_OPEN" ] || exit 1; printf '%s\\n' "$UPSTREAM_OPEN" ;;
  'api --hostname github.com repos/example/demo --jq '*) [ "$UPSTREAM" != unreadable ] || exit 1; printf '%s\\n' "$UPSTREAM" ;;
  api*) printf '%s\\n' "$MERGED" ;;
  *) exit 1 ;;
esac\n`, { mode: 0o755 })
  writeFileSync(join(bin, 'herdr'), `#!/bin/sh
case "$*" in
  "worktree list --cwd $HOME/demo") printf '%s\\n' "$WORKSPACES" ;;
  'workspace list') printf '%s\\n' '{"result":{"type":"workspace_list","workspaces":[]}}' ;;
  'pane process-info --pane ws-1:p1') printf '%s\\n' '{"result":{"type":"pane_process_info","process_info":{"pane_id":"ws-1:p1","shell_pid":987654,"foreground_process_group_id":987654,"foreground_processes":[{"name":"bash","pid":987654,"argv":["/bin/bash"],"cwd":"'"$HOME"'/side work"}]}}}' ;;
  'pane list --workspace ws-1') printf '%s\\n' "$PANES" ;;
  'worktree remove --workspace ws-1')
    echo "$*" > "$HOME/removed"
    exec "$GIT_BIN" -C "$HOME/demo" worktree remove -- "$HOME/side work" ;;
  *) exit 1 ;;
esac\n`, { mode: 0o755 })
  writeFileSync(join(bin, 'ps'), '#!/bin/sh\nprintf "987654 1\\n"\n', { mode: 0o755 })
  const workspace = {
    type: 'worktree_list', source: { repo_root: repo, source_checkout_path: tree, source_workspace_id: 'ws-1' },
    worktrees: [{ path: tree, branch: 'topic', open_workspace_id: 'ws-1', is_linked_worktree: true, is_prunable: false, is_detached: false, is_bare: false }],
  }
  const live = {
    OPEN: '[]', UPSTREAM: '', UPSTREAM_OPEN: '[]', MERGED: '[]', TIP: main, PUSHED: '', ALLOWED: 'yes',
    WORKSPACES: JSON.stringify({ result: workspace }), PANES: JSON.stringify({ result: { type: 'pane_list', panes: [{
      workspace_id: 'ws-1', pane_id: 'ws-1:p1', terminal_id: 'term_1', tab_id: 'ws-1:t1', revision: 1,
      cwd: tree, foreground_cwd: tree, focused: false, agent_status: 'unknown',
    }] } }),
  }
  const ctx: CleanupContext = {
    home: root, inUse: async () => undefined, canApply: async () => true,
    exec: async (script, args) => {
      const r = spawnSync('sh', ['-c', `session_allowed() { [ "$ALLOWED" = yes ]; }\n${script}`, 'sh', ...args], {
        cwd: root, encoding: 'utf8', timeout: 5000,
        env: { ...env, ...live, GIT_BIN: actual, PATH: `${bin}:${process.env.PATH}` },
      })
      return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() }
    },
  }
  const commit = () => {
    writeFileSync(join(tree, 'file'), 'new')
    git(tree, 'commit', '-am', 'change')
    return git(tree, 'rev-parse', 'HEAD')
  }
  const remove = () => removeCheckout(ctx, receipt, ['main', 'staging'])
  return { repo, tree, ctx, git, live, main, admin, receipt, commit, remove }
}

describe('session cleanup of owned checkouts', () => {
  it('removes only the freshly created receipt target, never its branch or another linked tree', async () => {
    const { repo, tree, ctx, git, main, remove } = fixture()
    const other = join(ctx.home, 'other')
    git(repo, 'worktree', 'add', '-b', 'other', other)
    ctx.canApply = async () => false
    expect(await remove()).toMatchObject({ status: 'kept' })
    expect(existsSync(tree)).toBe(true)
    ctx.canApply = async () => true
    expect(await remove()).toMatchObject({ status: 'cleared' })
    expect(existsSync(tree)).toBe(false)
    expect(existsSync(other)).toBe(true)
    expect(git(repo, 'rev-parse', 'topic')).toBe(main)
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(main)
  })

  it('does not adopt another registration even when the path and inode numbers match', async () => {
    const { admin, remove, tree } = fixture()
    writeFileSync(join(admin, 'wherdr-owner'), 'different:owner')
    expect(await remove()).toMatchObject({ status: 'kept', reason: expect.stringMatching(/ownership/) })
    expect(existsSync(tree)).toBe(true)
  })

  it.each(['Git', 'rm'])('no longer keeps a checkout removed by hand with %s', async tool => {
    const { repo, tree, git, main, remove } = fixture()
    if (tool === 'Git') git(repo, 'worktree', 'remove', tree)
    else rmSync(tree, { recursive: true })
    expect(await remove()).toMatchObject({ status: 'cleared' })
    expect(git(repo, 'rev-parse', 'topic')).toBe(main)
  })

  it('no longer keeps a Herdr checkout removed by hand while its workspace stays open', async () => {
    const { tree, receipt, remove } = fixture()
    receipt.workspace = 'ws-1'
    rmSync(tree, { recursive: true })
    expect(await remove()).toMatchObject({ status: 'cleared' })
  })

  it('keeps a checkout whose path is now a broken link, or whose machine cannot answer', async () => {
    const { tree, ctx, remove } = fixture()
    rmSync(tree, { recursive: true })
    symlinkSync(join(ctx.home, 'elsewhere'), tree)
    expect(await remove()).toMatchObject({ status: 'kept' })
    rmSync(tree)
    ctx.exec = async () => ({ code: 255, out: '', err: 'offline' })
    expect(await remove()).toMatchObject({ status: 'kept' })
  })

  it('accepts a squash merge only for the exact PR head', async () => {
    const { tree, remove, live, main, commit } = fixture()
    const head = commit()
    live.MERGED = JSON.stringify([main])
    expect(await remove()).toMatchObject({ status: 'kept', reason: expect.stringMatching(/Commit not found/) })
    live.MERGED = JSON.stringify([head])
    expect(await remove()).toMatchObject({ status: 'cleared' })
    expect(existsSync(tree)).toBe(false)
  })

  it('accepts an exact merged PR even when the protected tip is not available locally', async () => {
    const { live, commit, remove } = fixture()
    live.MERGED = JSON.stringify([commit()])
    live.TIP = 'a'.repeat(40)
    expect(await remove()).toMatchObject({ status: 'cleared' })
  })

  it('requires the exact live topic tip, not a stale tracking ref or an unprotected descendant', async () => {
    const { tree, remove, repo, git, commit, live } = fixture()
    const head = commit()
    git(repo, 'update-ref', 'refs/remotes/origin/main', head)
    git(repo, 'update-ref', 'refs/remotes/origin/topic', head)
    expect(await remove()).toMatchObject({ status: 'kept', reason: expect.stringMatching(/Commit not found/) })
    live.PUSHED = git(repo, 'commit-tree', 'HEAD^{tree}', '-p', head, '-m', 'descendant')
    expect(await remove()).toMatchObject({ status: 'kept' })
    expect(existsSync(tree)).toBe(true)
    live.PUSHED = head
    expect(await remove()).toMatchObject({ status: 'cleared' })
  })

  it('recognises a detached ancestor of the live tip', async () => {
    const { tree, remove, git, main, live, commit, receipt } = fixture()
    live.TIP = commit()
    git(tree, 'checkout', '--detach', main)
    receipt.branch = ''
    expect(await remove()).toMatchObject({ status: 'cleared' })
    expect(existsSync(tree)).toBe(false)
  })

  it('accepts identical ignored content and ordinary dependency output', async () => {
    const { tree, repo, remove } = fixture()
    for (const dir of [tree, repo]) writeFileSync(join(dir, '.env.local'), 'same')
    mkdirSync(join(tree, 'node_modules'))
    writeFileSync(join(tree, 'node_modules', 'package.js'), 'output')
    expect(await remove()).toMatchObject({ status: 'cleared' })
  })

  const outputs = [
    'node_modules', '.nuxt', '.output', '.next', '.turbo', '.vite',
    '.svelte-kit', '.astro', '.wrangler/tmp', 'coverage', 'test-results', 'playwright-report',
    '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
  ]
  function put(tree: string, relative: string) {
    const file = join(tree, relative)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'local')
  }

  it('clears ignored build folders, generated files and configured project folders', async () => {
    const { tree, ctx, remove } = fixture(['packages/', 'tools/'])
    ctx.rebuildable = ['./tools/generated files/']
    for (const dir of outputs) put(tree, `packages/app/${dir}/nested/output`)
    for (const file of ['app.tsbuildinfo', '.eslintcache', '.DS_Store', 'target/debug/app', '.venv/bin/tool']) put(tree, `packages/app/${file}`)
    writeFileSync(join(tree, 'packages/app/target/CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n# Created by a tool\n')
    writeFileSync(join(tree, 'packages/app/.venv/pyvenv.cfg'), 'home = /usr/bin\ninclude-system-site-packages = false\nversion = 3.12.3\n')
    put(tree, 'tools/generated files/nested/output')
    expect(await remove()).toMatchObject({ status: 'cleared' })
    expect(existsSync(tree)).toBe(false)
  })

  it.each(['dist/app.js', 'debug.log', 'tools/generated/file'])('keeps nonignored %s', async path => {
    const { tree, ctx, remove } = fixture()
    ctx.rebuildable = ['tools/generated']
    put(tree, path)
    expect(await remove()).toMatchObject({ status: 'kept', reason: expect.stringMatching(/untracked/i) })
    expect(existsSync(join(tree, path))).toBe(true)
  })

  it.each([
    'dist/.env.local', 'vendor/one.sqlite-wal', 'tools/generated/private.key', 'tools/generated/data/cache.log',
    'tools/generated/signer.pem', '.wrangler/state/state.bin', 'tools/generated-extra/file', 'other/tools/generated/file',
    'notes', 'dist', 'debug.log/notes', 'report.log.bak',
    'out/report.csv', 'build/notes', 'dist/app.js', 'vendor/patched.c', 'target/data', '.cache/work', 'debug.log', 'CACHEDIR.TAG',
  ])('keeps ignored sensitive or unknown content: %s', async path => {
    const { tree, ctx, remove } = fixture(['*', '!.gitignore', '!file'])
    ctx.rebuildable = ['tools/generated']
    put(tree, path)
    expect(await remove()).toMatchObject({ status: 'kept', reason: expect.stringMatching(/ignored/i) })
    expect(readFileSync(join(tree, path), 'utf8')).toBe('local')
  })

  it.each(['CACHEDIR.TAG', 'pyvenv.cfg'])('keeps files beside a %s that no tool wrote', async marker => {
    const { tree, remove } = fixture()
    put(tree, `local/${marker}`)
    put(tree, 'local/notes')
    expect(await remove()).toMatchObject({ status: 'kept', reason: expect.stringMatching(/ignored/i) })
  })

  const rootPane = { pane: 'ws-1:p1', terminal: 'term_1', tab: 'ws-1:t1', revision: 0 }
  it('removes the untouched Herdr root shell through Herdr only', async () => {
    const { ctx, receipt, remove, tree, repo, git, main } = fixture()
    receipt.workspace = 'ws-1'
    receipt.rootPane = rootPane
    ctx.inUse = async (path, workspace) => path === tree && workspace === receipt.workspace ? undefined : 'Workspace busy'
    expect(await remove()).toMatchObject({ status: 'cleared' })
    expect(readFileSync(join(ctx.home, 'removed'), 'utf8').trim()).toBe('worktree remove --workspace ws-1')
    expect(existsSync(tree)).toBe(false)
    expect(git(repo, 'rev-parse', 'topic')).toBe(main)
  })

  it('uses Git only after proving the workspace closed and the same checkout is no longer open', async () => {
    const { receipt, live, remove, tree, ctx } = fixture()
    receipt.workspace = 'ws-1'
    const list = JSON.parse(live.WORKSPACES)
    delete list.result.worktrees[0].open_workspace_id
    live.WORKSPACES = JSON.stringify(list)
    expect(await remove()).toMatchObject({ status: 'cleared' })
    expect(existsSync(join(ctx.home, 'removed'))).toBe(false)
    expect(existsSync(tree)).toBe(false)
  })
  it.each([{ focused: true }, { agent_status: 'working' }, { revision: 3 }, { terminal_id: 'term_other' },
    { foreground_cwd: '/other' }])('protects a changed root pane: %o', async change => {
    const { receipt, live, remove, tree } = fixture()
    receipt.workspace = 'ws-1'
    receipt.rootPane = rootPane
    const listing = JSON.parse(live.PANES)
    Object.assign(listing.result.panes[0], change)
    live.PANES = JSON.stringify(listing)
    expect(await remove()).toMatchObject({ status: 'kept' })
    expect(existsSync(tree)).toBe(true)
  })
  it('keeps an idle-looking Herdr pane with a background job', async () => {
    const { receipt, ctx, remove, tree } = fixture()
    receipt.workspace = 'ws-1'
    receipt.rootPane = rootPane
    writeFileSync(join(ctx.home, 'bin/ps'), '#!/bin/sh\nprintf "987654 1\\n987655 987654\\n"\n')
    expect(await remove()).toMatchObject({ status: 'kept', reason: expect.stringMatching(/workspace/i) })
    expect(existsSync(tree)).toBe(true)
  })
  const cases: [string, (f: Fixture) => void, RegExp][] = [
    ['wrong identity', ({ receipt }) => { receipt.identity = '1:2:3:4' }, /ownership/i],
    ['branch switched', ({ git, tree }) => { git(tree, 'checkout', '-b', 'another') }, /branch/i],
    ['detached since creation', ({ git, tree }) => { git(tree, 'checkout', '--detach') }, /branch/i],
    ['locked', ({ git, repo, tree }) => { git(repo, 'worktree', 'lock', tree) }, /locked/i],
    ['tracked change', ({ tree }) => writeFileSync(join(tree, 'file'), 'edit'), /uncommitted/i],
    ['untracked change', ({ tree }) => writeFileSync(join(tree, 'extra'), 'edit'), /untracked/i],
    ['staged deletion', ({ tree, git }) => { git(tree, 'rm', 'file') }, /uncommitted/i],
    ['hidden tracked change', ({ tree, git }) => {
      git(tree, 'update-index', '--assume-unchanged', 'file'); writeFileSync(join(tree, 'file'), 'edit')
    }, /hiding/i],
    ['ignored local database', ({ tree }) => { writeFileSync(join(tree, 'local.db'), 'local') }, /ignored/i],
    ['different environment', ({ tree, repo }) => {
      writeFileSync(join(tree, '.env.test'), 'different'); writeFileSync(join(repo, '.env.test'), 'elsewhere')
    }, /ignored/i],
    ['linked main copy', ({ tree, repo }) => {
      writeFileSync(join(tree, '.env'), 'same'); symlinkSync(join(tree, '.env'), join(repo, '.env'))
    }, /ignored/i],
    ['database in build output', ({ tree }) => {
      mkdirSync(join(tree, 'node_modules')); writeFileSync(join(tree, 'node_modules', 'one.sqlite-wal'), 'data')
    }, /ignored/i],
    ['nested repository in ignored dependencies', ({ tree, git }) => { git(tree, 'init', 'node_modules/inner') }, /another checkout/],
    ['open PR on pushed branch', ({ live, commit }) => {
      live.PUSHED = commit(); live.OPEN = JSON.stringify([{ headRefName: 'topic', headRefOid: 'b'.repeat(40) }])
    }, /open pull/i],
    ['open PR with same commit', ({ live, main }) => { live.OPEN = JSON.stringify([{ headRefName: 'other', headRefOid: main }]) }, /open pull/i],
    ['open PR from a fork', ({ live, main }) => {
      live.UPSTREAM = 'upstream/demo'; live.UPSTREAM_OPEN = JSON.stringify([{ headRefName: 'topic', headRefOid: main }])
    }, /open pull/i],
    ['unreadable origin of a fork', ({ live }) => { live.UPSTREAM = 'unreadable' }, /could not/i],
    ['unreadable PRs of a fork\'s origin', ({ live }) => { live.UPSTREAM = 'upstream/demo'; live.UPSTREAM_OPEN = '' }, /could not/i],
    ['commit left on a detached HEAD', ({ git, tree, commit }) => {
      git(tree, 'checkout', '--detach'); commit(); git(tree, 'checkout', 'topic')
    }, /no branch holds/i],
    ['dependency changed during the check', ({ ctx, tree }) => {
      mkdirSync(join(tree, 'node_modules')); writeFileSync(join(tree, 'node_modules/one.js'), 'aaa')
      ctx.inUse = vi.fn().mockResolvedValueOnce(undefined).mockImplementation(async () => { writeFileSync(join(tree, 'node_modules/one.js'), 'bbb') })
    }, /changed during/i],
    ['main copy changed during the check', ({ ctx, tree, repo }) => {
      for (const dir of [tree, repo]) writeFileSync(join(dir, '.env'), 'A=a')
      ctx.inUse = vi.fn().mockResolvedValueOnce(undefined).mockImplementation(async () => { writeFileSync(join(repo, '.env'), 'A=b') })
    }, /changed during/i],
    ['unreadable PR response', ({ live }) => { live.OPEN = 'bad response' }, /could not/i],
    ['unreachable origin', ({ live }) => { live.TIP = '' }, /could not/i],
    ['missing remote object', ({ live }) => { live.TIP = 'a'.repeat(40) }, /could not/i],
    ['active terminal', ({ ctx }) => { ctx.inUse = async () => 'Terminal in use' }, /terminal/i],
    ['active process', () => { vi.mocked(processRefusal).mockResolvedValue('Process in use') }, /process/i],
    ['unreadable process list', () => { vi.mocked(processRefusal).mockRejectedValue(new Error('private details')) }, /^Could not check this checkout$/],
    ['consent revoked before removal', ({ ctx }) => { ctx.canApply = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false) }, /authorised/i],
    ['session no longer authorised on host', ({ live }) => { live.ALLOWED = 'no' }, /paused/i],
    ['checkout changed before removal', ({ ctx, tree }) => {
      ctx.inUse = vi.fn().mockResolvedValueOnce(undefined).mockImplementation(async () => { writeFileSync(join(tree, 'extra'), 'new work') })
    }, /untracked/i],
    ['new open PR before removal', ({ ctx, live, main }) => {
      ctx.canApply = vi.fn().mockResolvedValueOnce(true).mockImplementation(async () => {
        live.OPEN = JSON.stringify([{ headRefName: 'topic', headRefOid: main }]); return true
      })
    }, /open pull/i],
    ['commit changed before removal', ({ ctx, commit }) => {
      ctx.inUse = vi.fn().mockResolvedValueOnce(undefined).mockImplementation(async () => { commit() })
    }, /changed commit/i],
    ['new workspace before removal', ({ ctx }) => {
      ctx.inUse = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue('Workspace active')
    }, /workspace/i],
    ['new process before removal', () => { vi.mocked(processRefusal).mockResolvedValueOnce(undefined).mockResolvedValue('Busy now') }, /busy/i],
    ['Herdr workspace points elsewhere', ({ receipt, live, repo }) => {
      receipt.workspace = 'ws-1'
      const listing = JSON.parse(live.WORKSPACES)
      listing.result.worktrees[0].path = repo
      live.WORKSPACES = JSON.stringify(listing)
    }, /workspace/i],
    ['Herdr pane opened before removal', ({ ctx, receipt, live }) => {
      receipt.workspace = 'ws-1'
      receipt.rootPane = rootPane
      ctx.inUse = vi.fn().mockResolvedValueOnce(undefined).mockImplementation(async () => {
        live.PANES = JSON.stringify({ result: { type: 'pane_list', panes: [{ id: 'pane-1' }] } })
      })
    }, /workspace/i],
  ]
  it.each(cases)('keeps: %s', async (_, arrange, reason) => {
    const f = fixture()
    arrange(f)
    expect(await f.remove()).toMatchObject({ status: 'kept', reason: expect.stringMatching(reason) })
    expect(existsSync(f.tree)).toBe(true)
  })

  it('removes a branch whose earlier commits are still in its reflog', async () => {
    const { git, tree, main, commit, remove } = fixture()
    commit()
    git(tree, 'reset', '--hard', main)
    expect(await remove()).toMatchObject({ status: 'cleared' })
  })

  it.each(['tree', 'admin'] as const)('keeps a replaced %s even with identical files and branch', async key => {
    const f = fixture()
    f.ctx.inUse = vi.fn().mockResolvedValueOnce(undefined).mockImplementation(async () => {
      const path = f[key], old = join(f.ctx.home, 'original')
      renameSync(path, old)
      cpSync(old, path, { recursive: true })
    })
    expect(await f.remove()).toMatchObject({ status: 'kept', reason: expect.stringMatching(/ownership/i) })
    expect(existsSync(f.tree)).toBe(true)
  })
})
