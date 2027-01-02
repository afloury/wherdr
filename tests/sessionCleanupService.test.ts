import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { PmLaunchDeps } from '../server/utils/pmLaunch'

// Keep the machine transport real, but never inspect other processes on the
// test host. Both process checks have separate disposable process fixtures.
vi.mock('../server/utils/sessionCleanup/process', () => ({ processRefusal: async () => undefined }))
vi.mock('../server/utils/sessionCleanup/temps', () => ({ removeTemps: async () => [] }))

// A disposable home with a real repository and a machine transport that runs there.
function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'session-service-')))
  const root = join(home, '.cache/wherdr/session-cleanup')
  const bin = join(home, '.local/bin')
  const env = { HOME: home, PATH: process.env.PATH!, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const sh = (script: string, ...args: string[]) => execFileSync('sh', ['-ec', script, 'sh', ...args], { encoding: 'utf8', cwd: home, env }).trim()
  const calls: string[] = []
  vi.stubEnv('DATA_DIR', join(home, 'data'))
  const terminal = { get: async (): Promise<unknown> => { throw new Error('Unexpected terminal') } }
  const deps = {
    machines: () => [{ key: 'remote', label: 'box', local: false, status: 'online', error: null }],
    store: { projects: async () => [], runs: async () => [] },
    async call(method: string, params: { argv: string[], input?: string, on: string }) {
      calls.push(method)
      if (method === 'terminal.list') return { machines: [{ name: 'box', state: 'connected' }], terminals: [] }
      if (method === 'doc.get') return { value: null }
      if (method === 'terminal.get') return terminal.get()
      if (method !== 'machine.exec' || params.on !== 'box') throw new Error('Unexpected destination')
      const result = spawnSync(params.argv[0]!, params.argv.slice(1), { env, cwd: home, input: Buffer.from(params.input ?? '', 'base64'), timeout: 5000 })
      return { code: result.status, stdout: result.stdout.toString('base64'), stderr: result.stderr.toString('base64') }
    },
  } as unknown as PmLaunchDeps
  function repository(gh: string) {
    sh(`git init -qb main repo
      git -C repo -c user.name=Example -c user.email=user@example.com commit -qm initial --allow-empty
      git -C repo worktree add -qb existing ../existing`)
    const actual = sh('command -v git')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'git'), `#!/bin/sh
case "$1" in
remote) echo https://github.com/example/demo.git ;;
ls-remote) printf '%s\\trefs/heads/main\\n' "$("${actual}" rev-parse HEAD)" ;;
*) exec "${actual}" "$@";;
esac`, { mode: 0o700 })
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\ncase "$*" in *' repos/example/demo '*) exit 0 ;; esac\n${gh}`, { mode: 0o700 })
  }
  return { home, root, sh, calls, deps, terminal, repository }
}

// Checkouts are recorded on Linux only.
const linux = it.runIf(process.platform === 'linux')
linux('delivers the opt-in to a connected machine and removes only its ended session’s newly registered checkout', async () => {
  const { home, root, sh, calls, deps, repository } = fixture()
  let owner = ''
  try {
    // The server reads DATA_DIR once at import; bind it to the fixture first.
    const { sessionTick, setSessionCleanup, sessionSettings } = await import('../server/utils/sessionCleanup/service')
    await sessionTick(deps)
    expect(calls).toEqual([])
    repository('echo "[]"')
    await setSessionCleanup(deps, true)
    owner = sh('node "$1/launch.mjs" "$$" claude "" "" example; :', root)
    expect(owner).toMatch(/^[a-f0-9-]{36}$/)
    const dir = join(root, 'owners', owner)
    sh('export PATH="$1/bin:$PATH" WHERDR_SESSION_OWNER="$2"; git -C repo worktree add -qb topic ../topic', root, owner)
    sh(`export PATH="$1/bin:$PATH" WHERDR_SESSION_OWNER="$2" TMPDIR="/tmp/wherdr-$2/t"
      git -C repo worktree add -qb in-temp "$TMPDIR/side"`, root, owner)
    expect(existsSync(join(dir, 'scratch/side/.git'))).toBe(true)
    writeFileSync(join(dir, 'ended'), owner, { mode: 0o600 })
    await sessionTick(deps)
    await vi.waitFor(() => expect(existsSync(join(dir, 'done'))).toBe(true), { timeout: 5000 })
    expect(existsSync(join(home, 'topic'))).toBe(false)
    expect(existsSync(join(dir, 'scratch/side'))).toBe(false)
    expect(sh('git -C repo rev-parse in-temp')).toBe(sh('git -C repo rev-parse main'))
    expect(existsSync(join(home, 'existing'))).toBe(true)
    expect(sh('git -C repo rev-parse topic')).toBe(sh('git -C repo rev-parse main'))
    expect(sessionSettings().kept).toEqual([])
    const generation = readFileSync(join(root, 'enabled'), 'utf8')
    await setSessionCleanup(deps, false)
    expect(existsSync(join(root, 'enabled'))).toBe(false)
    await setSessionCleanup(deps, true)
    expect(readFileSync(join(root, 'enabled'), 'utf8')).not.toBe(generation)
    await setSessionCleanup(deps, false)
  } finally {
    vi.unstubAllEnvs()
    if (/^[a-f0-9-]{36}$/.test(owner)) rmSync(`/tmp/wherdr-${owner}`, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
}, 15_000)

linux('removes a kept checkout once its pull request closes, after herdr-core forgot the terminal', async () => {
  const { home, root, sh, calls, deps, terminal, repository } = fixture()
  // A fresh server each time: it keeps only what it persisted. Dynamic imports,
  // since only a re-evaluated module simulates that restart.
  const restart = async () => {
    vi.resetModules()
    const { CoreError } = await import('../server/utils/core')
    return { CoreError, ...await import('../server/utils/sessionCleanup/service') }
  }
  let owner = ''
  try {
    let server = await restart()
    repository('cat "$HOME/prs.json"')
    terminal.get = async () => ({ address: 'box/t1', cwd: home, state: 'finished', reason: 'exited' })
    await server.setSessionCleanup(deps, true)
    owner = sh('HC_TERMINAL_ID=t1 node "$1/launch.mjs" "$$" claude "" "" example; :', root)
    const dir = join(root, 'owners', owner)
    sh('export PATH="$1/bin:$PATH" WHERDR_SESSION_OWNER="$2"; git -C repo worktree add -qb topic ../topic', root, owner)
    const head = sh('git -C repo rev-parse topic')
    writeFileSync(join(home, 'prs.json'), JSON.stringify([{ headRefName: 'topic', headRefOid: head }]))
    await server.sessionTick(deps)
    await vi.waitFor(() => expect(server.sessionSettings().kept).toEqual([{ machine: 'remote', name: 'repo/topic', reason: 'Open pull request' }]), { timeout: 5000 })
    writeFileSync(join(home, 'prs.json'), '[]')

    server = await restart()
    const { CoreError } = server
    terminal.get = async () => { throw new CoreError('timeout', 'No answer') }
    calls.length = 0
    await server.sessionTick(deps)
    await vi.waitFor(() => expect(calls).toContain('terminal.get'), { timeout: 5000 })
    expect(existsSync(join(home, 'topic'))).toBe(true)

    server = await restart()
    const Gone = server.CoreError
    terminal.get = async () => { throw new Gone('not_found', 'No such terminal') }
    await server.sessionTick(deps)
    await vi.waitFor(() => {
      expect(existsSync(join(dir, 'done'))).toBe(true)
      expect(server.sessionSettings().kept).toEqual([])
    }, { timeout: 5000 })
    expect(existsSync(join(home, 'topic'))).toBe(false)
    expect(sh('git -C repo rev-parse topic')).toBe(head)
    await server.setSessionCleanup(deps, false)
  } finally {
    vi.unstubAllEnvs()
    if (/^[a-f0-9-]{36}$/.test(owner)) rmSync(`/tmp/wherdr-${owner}`, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
}, 30_000)
