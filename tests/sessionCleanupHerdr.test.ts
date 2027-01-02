import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { removeCheckout } from '../server/utils/sessionCleanup/checkouts'
import type { CleanupContext } from '../server/utils/sessionCleanup/context'
import { processRefusal } from '../server/utils/sessionCleanup/process'
import type { Checkout } from '../server/utils/sessionCleanup/records'
import { wrapperFiles } from '../server/utils/sessionCleanup/wrappers'

// Process inventory has its own tests; here it must not read this host's runtimes or files.
vi.mock('../server/utils/sessionCleanup/process', () => ({ processRefusal: vi.fn() }))

// The host's own session-cleanup wrappers would re-enter the ones under test.
function find(name: string) {
  return (process.env.PATH ?? '').split(delimiter)
    .filter(dir => dir && !dir.includes('session-cleanup'))
    .map(dir => join(dir, name))
    .find(file => {
      try {
        fs.accessSync(file, fs.constants.X_OK)
        return true
      } catch {
        return false
      }
    })
}
const realHerdr = find('herdr')
const realGit = find('git')!
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

describe.skipIf(!realHerdr)('session cleanup of a checkout created through real Herdr', () => {
  let home: string, repo: string, tree: string, root: string, log: string, owner: string
  let env: Record<string, string>, server: ChildProcess

  function run(command: string, args: string[]) {
    const result = spawnSync(command, args, { cwd: repo, env, encoding: 'utf8', timeout: 10000 })
    if (result.status !== 0) throw new Error(result.stderr || result.stdout || String(result.error))
    return result.stdout.trim()
  }
  const git = (...args: string[]) => run('git', args)
  const herdr = (...args: string[]) => run('herdr', args)
  function executable(name: string, body: string) {
    fs.writeFileSync(join(home, 'tools', name), '#!/bin/sh\n' + body, { mode: 0o700 })
  }

  beforeEach(async () => {
    // Herdr's socket paths must fit in sun_path: macOS's TMPDIR is too long.
    home = fs.realpathSync(fs.mkdtempSync('/tmp/wh-'))
    repo = join(home, 'demo')
    tree = join(home, 'side work')
    root = join(home, '.cache/wherdr/session-cleanup')
    log = join(home, 'herdr.log')
    for (const dir of ['demo', 'tools', 'c', 'r']) fs.mkdirSync(join(home, dir), { mode: 0o700 })
    env = {
      HOME: home, XDG_CONFIG_HOME: join(home, 'c'), XDG_RUNTIME_DIR: join(home, 'r'), TMPDIR: home,
      SHELL: '/bin/bash', GIT_CONFIG_NOSYSTEM: '1',
      PATH: [join(home, 'tools'), dirname(process.execPath), dirname(realGit), '/usr/bin', '/bin'].join(delimiter),
    }

    git('init', '-q', '-b', 'main')
    git('-c', 'user.name=Example', '-c', 'user.email=user@example.com', 'commit', '--allow-empty', '-qm', 'base')
    executable('git', `case "$1" in
  remote) echo https://github.com/example/demo.git ;;
  ls-remote) printf '%s\\trefs/heads/main\\n' ${git('rev-parse', 'HEAD')} ;;
  *) exec ${quote(realGit)} "$@" ;;
esac\n`)
    executable('gh', `case "$1" in pr|api) echo '[]' ;; *) exit 1 ;; esac\n`)
    const session = `t${randomUUID().slice(0, 6)}`
    executable('herdr', `printf '%s\\n' "$*" >> ${quote(log)}
exec ${quote(realHerdr!)} --session ${session} "$@"\n`)

    server = spawn(realHerdr!, ['--session', session, 'server'], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const ready = Promise.withResolvers<void>()
    let output = ''
    const read = (data: Buffer) => {
      output += data
      if (output.includes('api socket:')) ready.resolve()
    }
    server.stdout!.on('data', read)
    server.stderr!.on('data', read)
    server.on('error', ready.reject)
    server.on('exit', () => ready.reject(new Error(output)))
    await ready.promise

    const generation = randomUUID()
    owner = randomUUID()
    fs.mkdirSync(join(root, 'bin'), { recursive: true, mode: 0o700 })
    fs.mkdirSync(join(root, 'owners', owner), { recursive: true, mode: 0o700 })
    for (const [name, content] of Object.entries(wrapperFiles)) fs.writeFileSync(join(root, name), content, { mode: 0o700 })
    fs.writeFileSync(join(root, 'owners', owner, 'owner.json'), JSON.stringify({ id: owner, generation }))
    fs.writeFileSync(join(root, 'enabled'), generation + '\n')
  }, 20000)

  afterEach(async () => {
    vi.resetAllMocks()
    // No exit code yet means this test's server is still running.
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit')
      const stop = spawnSync('herdr', ['server', 'stop'], { env, timeout: 10000 })
      if (stop.status !== 0) server.kill('SIGKILL')
      await exited
    }
    if (home) fs.rmSync(home, { recursive: true, force: true })
  }, 20000)

  function create() {
    const out = run('env', [
      `PATH=${join(root, 'bin')}${delimiter}${env.PATH}`, `WHERDR_SESSION_OWNER=${owner}`,
      'herdr', 'worktree', 'create', '--cwd', repo, '--branch', 'topic', '--base', 'main',
      '--path', tree, '--label', 'topic', '--no-focus',
    ])
    const { result } = JSON.parse(out)
    const folder = join(root, 'owners', owner)
    const receipts: Checkout[] = fs.readdirSync(folder).filter(name => /^tree-.*\.json$/.test(name))
      .map(name => JSON.parse(fs.readFileSync(join(folder, name), 'utf8')))
    const workspace: string = result.workspace.workspace_id
    expect(receipts).toEqual([expect.objectContaining({ owner, repo, path: tree, branch: 'topic', workspace })])
    const pane: string = result.root_pane.pane_id
    // Let the shell finish starting, so that it is the pane's only process.
    herdr('pane', 'wait-output', pane, '--match', '$', '--timeout', '10000')
    return { receipt: receipts[0]!, workspace, pane }
  }

  async function remove(receipt: Checkout) {
    const ctx: CleanupContext = {
      home, inUse: async () => undefined, canApply: async () => true,
      exec: async (script, args) => {
        const r = spawnSync('sh', ['-c', `session_allowed() { true; }\n${script}`, 'sh', ...args], {
          cwd: home, env, encoding: 'utf8', timeout: 10000,
        })
        return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() }
      },
    }
    fs.writeFileSync(log, '')
    return removeCheckout(ctx, receipt, ['main'])
  }

  function expectRemoved() {
    expect(fs.existsSync(tree)).toBe(false)
    expect(git('worktree', 'list', '--porcelain')).not.toContain(tree)
    expect(git('rev-parse', 'topic')).toBe(git('rev-parse', 'main'))
  }

  it('removes an untouched workspace and its pane through Herdr', async () => {
    const { receipt, workspace, pane } = create()
    const shell: number = JSON.parse(herdr('pane', 'process-info', '--pane', pane)).result.process_info.shell_pid
    expect(shell).toEqual(expect.any(Number))

    expect(await remove(receipt)).toMatchObject({ status: 'cleared' })
    expectRemoved()
    expect(fs.readFileSync(log, 'utf8').split('\n')).toContain(`worktree remove --workspace ${workspace}`)
    expect(() => herdr('pane', 'process-info', '--pane', pane)).toThrow(/not_found/)
    expect(() => herdr('pane', 'list', '--workspace', workspace)).toThrow(/workspace_not_found/)
    expect(processRefusal).toHaveBeenCalledWith(expect.anything(), tree, shell)
  }, 30000)

  it('removes the checkout through Git once its pane was closed', async () => {
    const { receipt, pane } = create()
    herdr('pane', 'close', pane)
    expect(fs.existsSync(tree)).toBe(true)

    expect(await remove(receipt)).toMatchObject({ status: 'cleared' })
    expectRemoved()
    expect(fs.readFileSync(log, 'utf8')).not.toContain('worktree remove')
    const calls: unknown[][] = vi.mocked(processRefusal).mock.calls
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.filter(call => call[2] !== undefined)).toEqual([])
  }, 30000)
})
