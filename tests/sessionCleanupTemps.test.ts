import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CleanupContext } from '../server/utils/sessionCleanup/context'
import type { Owner } from '../server/utils/sessionCleanup/records'
import { processRefusal } from '../server/utils/sessionCleanup/process'
import { removeTemps } from '../server/utils/sessionCleanup/temps'

// The open-file/container inventory has its own isolated tests. Never inspect
// the host's process table or signal anything except our disposable children.
vi.mock('../server/utils/sessionCleanup/process', () => ({ processRefusal: vi.fn() }))
const roots: string[] = [], children: ChildProcess[] = []
afterEach(() => {
  for (const p of children.splice(0)) if (p.exitCode === null && p.signalCode === null) p.kill()
  for (const home of roots.splice(0)) rmSync(home, { recursive: true, force: true })
  vi.resetAllMocks()
})

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'session temps-')))
  roots.push(home)
  const owner: Owner = { id: randomUUID(), generation: randomUUID(), pid: process.pid, start: 'start', program: 'omp', session: 'example', agent: 'main' }
  const base = join(home, '.cache/wherdr/session-cleanup/owners', owner.id)
  const scratch = join(base, 'scratch'), bin = join(home, 'bin')
  mkdirSync(scratch, { recursive: true, mode: 0o700 })
  mkdirSync(bin)
  const s = statSync(scratch, { bigint: true })
  writeFileSync(join(base, 'scratch.id'), `${s.dev}:${s.ino}`)
  writeFileSync(join(scratch, 'file'), 'temporary')
  writeFileSync(join(home, 'outside'), 'keep')
  const alias = join(home, `wherdr-${owner.id}`)
  mkdirSync(alias, { mode: 0o700 })
  symlinkSync(scratch, join(alias, 't'))
  const a = statSync(alias, { bigint: true })
  writeFileSync(join(base, 'alias.id'), `${a.dev}:${a.ino}`)
  const mounts = join(home, 'mounts')
  writeFileSync(mounts, '1 1 0:1 / / rw - tmpfs tmpfs rw\n')
  const ps = (pid = process.pid, tty = '?', start = 'Tue Jan  1 00:00:00 2030') => writeFileSync(join(bin, 'ps'), `#!/bin/sh\necho '${pid} ${process.getuid!()} ${tty} S ${start}'\n`, { mode: 0o755 })
  ps()
  writeFileSync(join(bin, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 })
  const env = { HOME: home, TMPDIR: scratch, PATH: `${bin}:${process.env.PATH}` }
  const ctx: CleanupContext = {
    home, inUse: async () => undefined, canApply: async () => true,
    exec: async (script, args) => {
      const isolated = script.replaceAll('/proc/self/mountinfo', mounts).replace('cd -P /tmp', 'cd -P "$HOME"')
      const result = spawnSync('/bin/sh', ['-c', `session_allowed() { [ ! -e "$HOME/off" ]; }\n${isolated}`, 'sh', ...args], { cwd: home, env, encoding: 'utf8', timeout: 3000 })
      return { code: result.status, out: result.stdout, err: result.stderr }
    },
  }
  async function child(marker: string, flag?: string) {
    writeFileSync(join(home, 'pytest.py'), 'import signal\nprint("ready", flush=True)\nsignal.pause()\n')
    const args = flag === 'script' ? ['pytest.py', '-m', 'pytest'] : ['-m', 'pytest', ...(flag ? [flag] : [])]
    const p = spawn('python3', args, { cwd: home, env: { ...env, WHERDR_SESSION_OWNER: marker } })
    children.push(p)
    await once(p.stdout, 'data')
    ps(p.pid!)
    return p
  }
  return { home, owner, base, scratch, alias, ctx, ps, mounts, child, run: () => removeTemps(ctx, owner) }
}

describe('private session scratch', () => {
  it('removes scratch without following links to outside data', async () => {
    const f = fixture()
    symlinkSync(f.home, join(f.scratch, 'link'))
    expect(await f.run()).toMatchObject([{ kind: 'scratch', status: 'cleared' }])
    expect(existsSync(f.scratch)).toBe(false)
    expect(existsSync(f.alias)).toBe(false)
    expect(readFileSync(join(f.home, 'outside'), 'utf8')).toBe('keep')
    expect(await f.run()).toEqual([])
  })
  it.each(['replace', 'symlink', 'alias', 'mount', 'checkout', 'bare', 'agent', 'open file', 'off', 'remote off'])('keeps data on %s, including changes after inspection', async kind => {
    const f = fixture()
    if (kind === 'agent') f.ctx.inUse = async () => 'A workspace uses this folder'
    if (kind === 'open file') vi.mocked(processRefusal).mockResolvedValue('A process is using this folder')
    f.ctx.canApply = async () => {
      if (kind === 'replace' || kind === 'symlink') {
        renameSync(f.scratch, join(f.home, 'original'))
        if (kind === 'replace') mkdirSync(f.scratch, { mode: 0o700 })
        else symlinkSync(join(f.home, 'original'), f.scratch)
      }
      if (kind === 'mount') writeFileSync(f.mounts, `1 1 0:1 / ${f.scratch.replaceAll(' ', '\\040')}/nested rw - tmpfs tmpfs rw\n`)
      if (kind === 'alias') writeFileSync(join(f.alias, 'unrelated'), 'keep')
      if (kind === 'checkout') mkdirSync(join(f.scratch, 'nested/.git'), { recursive: true })
      if (kind === 'bare') for (const name of ['HEAD', 'refs', 'objects']) mkdirSync(join(f.scratch, name))
      if (kind === 'remote off') writeFileSync(join(f.home, 'off'), '')
      return kind !== 'off'
    }
    expect(await f.run()).toMatchObject([{ kind: 'scratch', status: 'kept' }])
    expect(existsSync(f.scratch)).toBe(true)
  })
})

describe.runIf(process.platform === 'linux')('leftover session tests', () => {
  it('signals only the pinned non-interactive runner', async () => {
    const f = fixture(), p = await f.child(f.owner.id)
    const exited = once(p, 'exit')
    expect((await f.run())[0]).toMatchObject({ kind: 'process', status: 'cleared' })
    expect(await exited).toEqual([null, 'SIGTERM'])
  })
  it.each(['other owner', 'name alone', 'watch', 'terminal', 'reused PID', 'off', 'remote off'])('does not signal on %s', async kind => {
    const flag = kind === 'watch' ? '--watch' : kind === 'name alone' ? 'script' : undefined
    const f = fixture(), p = await f.child(kind === 'other owner' ? f.owner.id + '-other' : f.owner.id, flag)
    if (kind === 'terminal') f.ps(p.pid!, 'pts/1')
    f.ctx.canApply = async () => {
      if (kind === 'reused PID') f.ps(p.pid!, '?', 'Tue Jan  1 00:00:01 2030')
      if (kind === 'remote off') writeFileSync(join(f.home, 'off'), '')
      return kind !== 'off'
    }
    const items = await f.run()
    expect(items.some(i => i.kind === 'process' && i.status === 'cleared')).toBe(false)
    expect(p.kill(0)).toBe(true)
  })
})
