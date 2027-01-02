import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CleanupContext } from '../server/utils/sessionCleanup/context'
import { processRefusal } from '../server/utils/sessionCleanup/process'
import { PATH_USERS } from '../shared/pm/procs'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

// Fake both OS inventories and all runtime CLIs. Never ask the host for its
// process list, container metadata or open files, even on the success path.
function fixture(os = 'Darwin', running = 'exit 1') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'disk-process-')))
  roots.push(root)
  const tree = join(root, 'my tree'), bin = join(root, 'bin'), proc = join(root, 'proc')
  for (const dir of [bin, `${tree}/sub`, `${proc}/self`, `${proc}/2/fd`, `${proc}/3/fd`]) mkdirSync(dir, { recursive: true })
  const command = (name: string, script: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  symlinkSync('/usr/bin/perl', join(bin, 'perl'))
  command('uname', `echo ${os}`)
  const uid = process.getuid!(), other = uid + 1
  const ancestry = (name = 'helper', parent = 1) => {
    command('ps', `case "$3" in
      comm=) echo perl ;;
      pid=,comm=) ${running} ;;
      *) echo "$PPID 1 ${uid} S perl"; echo '2 3 ${other} S helper'; echo '3 4 ${uid} S helper'; echo '4 ${parent} ${uid} S ${name}' ;;
    esac`)
    for (const [pid, ppid, owner, comm] of [[2, 3, other, 'helper'], [3, 4, uid, 'helper'], [4, parent, uid, name]]) {
      writeFileSync(`${proc}/${pid}/status`, `Name:\t${comm}\nState: S\nPPid: ${ppid}\nUid: ${owner} ${owner}\n`)
    }
  }
  const mac = (records: string, code = 0) => command('lsof', `printf 'p%s\\0\\nfcwd\\0n/\\0\\np4\\0\\nfcwd\\0n/\\0\\n' "$PPID"\nprintf '${records}'\necho warning >&2\nexit ${code}`)
  mac('p3\\0\\nfcwd\\0n/\\0\\n')
  writeFileSync(`${proc}/self/mountinfo`, '1 1 0:1 / / rw - tmpfs tmpfs rw\n')
  mkdirSync(`${proc}/4/fd`, { recursive: true })
  ancestry()
  for (const pid of [2, 3, 4]) {
    writeFileSync(`${proc}/${pid}/maps`, '')
    if (pid !== 2) symlinkSync('/', `${proc}/${pid}/cwd`)
  }
  for (const cli of ['docker', 'podman', 'nerdctl']) command(cli, 'exit 0')
  const notes: string[] = []
  const ctx: CleanupContext = {
    home: root, canApply: async () => false, inUse: async () => undefined, note: msg => notes.push(msg),
    exec: async (script, args) => {
      const isolated = script.replaceAll('"/proc', `"${proc}`)
      const result = spawnSync('/bin/sh', ['-c', isolated, 'sh', ...args], { env: { PATH: bin }, encoding: 'utf8', timeout: 3000 })
      return { code: result.status, out: result.stdout, err: result.stderr }
    },
  }
  const hide = () => os === 'Darwin' ? mac('') : rmSync(`${proc}/3/fd`, { recursive: true })
  return { tree, proc, notes, mac, command, ctx, ancestry, hide, check: () => processRefusal(ctx, tree) }
}

describe('disk process guard', () => {
  it.each(['Darwin', 'Linux'])('counts unreadable other users without blocking on %s', async os => {
    const f = fixture(os)
    expect(await f.check()).toBeUndefined()
    expect(f.notes).toEqual([expect.stringMatching(/1 process/)])
  })
  it.each(['Darwin', 'Linux'])('preserves the non-session guard on %s', async os => {
    const f = fixture(os)
    f.hide()
    f.command('ps', 'exit 1')
    const run = () => f.ctx.exec(`platform=${os}\n${PATH_USERS}\npath_users "$1"`, [f.tree])
    expect(await run()).toEqual({ code: 0, out: '', err: '' })
    if (os === 'Darwin') f.mac(`p3\\0\\nfcwd\\0n${f.tree}\\0\\n`)
    else symlinkSync(f.tree, `${f.proc}/2/fd/7`)
    expect(await run()).toMatchObject({ code: 1, out: expect.stringMatching(/process is using/) })
  })
  it.each(['Darwin', 'Linux'])('keeps on missing process inventory evidence on %s', async os => {
    const f = fixture(os)
    f.hide()
    f.command('ps', 'exit 1')
    expect(await f.check()).toMatch(/could not check processes/i)
    expect(f.notes).toContainEqual(expect.stringMatching(/inventory incomplete/i))
  })
  it.each(['Linux', 'Darwin'])('exempts only the verified root shell cwd, never its open files on %s', async os => {
    const f = fixture(os)
    if (os === 'Linux') {
      rmSync(`${f.proc}/3/cwd`)
      symlinkSync(f.tree, `${f.proc}/3/cwd`)
    } else f.mac(`p3\\0\\nfcwd\\0n${f.tree}\\0\\n`)
    expect(await f.check()).toMatch(/process is using/i)
    expect(await processRefusal(f.ctx, f.tree, 3)).toBeUndefined()
    if (os === 'Linux') symlinkSync(`${f.tree}/file`, `${f.proc}/3/fd/7`)
    else f.mac(`p3\\0\\nfcwd\\0n${f.tree}\\0\\nf4\\0n${f.tree}/file\\0\\n`)
    expect(await processRefusal(f.ctx, f.tree, 3)).toMatch(/process is using/i)
  })
  it('keeps a folder used by another user even when their cwd is unreadable', async () => {
    const f = fixture('Linux')
    symlinkSync(`${f.tree}/sub/file`, `${f.proc}/2/fd/5`)
    expect(await f.check()).toMatch(/process is using/i)
  })
  describe.each(['Linux', 'Darwin'])('%s unreadable processes', os => {
    it('counts unrelated processes once per PID, even with multiple missing files', async () => {
      const f = fixture(os)
      f.hide()
      if (os === 'Linux') rmSync(`${f.proc}/3/maps`)
      expect(await f.check()).toBeUndefined()
      expect(f.notes).toEqual([expect.stringMatching(/2 processes.*1 .*user.*1 .*other/i)])
    })
    it.each(['owner', 'terminal', 'omp', 'claude', 'codex', 'herdr-core', 'herdr', 'Wherdr'])('keeps a descendant of %s', async root => {
      const f = fixture(os)
      f.hide()
      if (root === 'owner') f.ctx.ownerPid = 4
      else if (root === 'terminal') f.ctx.terminalPids = async () => [4]
      else f.ancestry(root)
      expect(await f.check()).toMatch(/could not check processes/i)
      expect(f.notes).toContainEqual(expect.stringMatching(/PID 3.*PID 4/))
    })
    it('keeps an unreadable owner itself but ignores unrelated other users under it', async () => {
      const f = fixture(os)
      f.ctx.ownerPid = 3
      expect(await f.check()).toBeUndefined()
      f.hide()
      expect(await f.check()).toMatch(/could not check processes/i)
    })
    it('keeps when ancestry cannot be established', async () => {
      const f = fixture(os)
      f.hide()
      f.ancestry('helper', 3)
      expect(await f.check()).toMatch(/could not check processes/i)
    })
  })
  it('keeps a mapped Linux executable', async () => {
    const f = fixture('Linux')
    writeFileSync(`${f.proc}/3/maps`, `123-456 r-xp 0 00:01 1 ${f.tree}/bin\n`)
    expect(await f.check()).toMatch(/process is using/i)
  })
  it('accepts lsof warnings only with a complete own inventory', async () => {
    const f = fixture()
    f.mac('p3\\0\\nfcwd\\0n/\\0\\n', 1)
    expect(await f.check()).toBeUndefined()
    f.mac('', 1)
    expect(await f.check()).toMatch(/could not check processes/i)
    f.mac('p3\\0\\nfcwd\\0n/\\0\\n', 2)
    expect(await f.check()).toMatch(/could not check processes/i)
  })
  it('keeps on failed terminal inventory without leaking error details', async () => {
    const f = fixture()
    f.ctx.terminalPids = async () => { throw new Error('private') }
    expect(await f.check()).toMatch(/could not check processes/i)
    expect(f.notes).toEqual([expect.stringMatching(/terminal/i)])
  })
  it('keeps when lsof reports a denied file even with a readable cwd under an agent', async () => {
    const f = fixture()
    f.ancestry('/opt/bin/claude')
    f.mac('p3\\0\\nfcwd\\0n/\\0\\nf4\\0nPermission denied\\0\\n')
    expect(await f.check()).toMatch(/could not check processes/i)
  })
  it('keeps an open file even if the same process has unreadable files', async () => {
    const f = fixture('Linux')
    rmSync(`${f.proc}/3/cwd`)
    symlinkSync(`${f.tree}/sub`, `${f.proc}/3/fd/7`)
    expect(await f.check()).toMatch(/process is using/i)
  })
  it.each(['cwd', '4'])('keeps a Mac process with descriptor %s inside', async fd => {
    const f = fixture()
    f.mac(`p2\\0\\nf${fd}\\0n${f.tree}/sub\\0\\n`)
    expect(await f.check()).toMatch(/process is using/i)
  })
  it.each(['self', 'parent', 'child', 'sibling'] as const)('compares container bind mounts by path segment: %s', async kind => {
    const f = fixture()
    const source = { self: f.tree, parent: `${f.tree}/..`, child: `${f.tree}/sub`, sibling: `${f.tree}2` }[kind]
    f.command('docker', `case "$1" in ps) echo abcd ;; inspect) echo '${JSON.stringify([{ Type: 'bind', Source: source }])}' ;; *) exit 1 ;; esac`)
    if (kind === 'sibling') expect(await f.check()).toBeUndefined()
    else expect(await f.check()).toMatch(/bind mount/i)
  })
  it.each(['exit 1', 'echo abcd', 'if [ "$1" = ps ]; then echo abcd; else exit 1; fi'])('keeps when runtime inspection fails or is unreadable: %s', async script => {
    const f = fixture()
    f.command('podman', script)
    expect(await f.check()).toMatch(/could not check container/i)
  })
  describe('runtime socket permission denied', () => {
    const denied = 'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock'
    const caller = 'echo "$PPID perl"'
    function runtime(os: string, running = caller, cli = 'docker', message = denied) {
      const f = fixture(os, running)
      f.command(cli, `echo '${message}' >&2; exit 1`)
      return f
    }
    it('clears with no running containers', async () => {
      const f = runtime('Linux', `${caller}; echo "101 containerd"`)
      expect(await f.check()).toBeUndefined()
    })
    it('keeps on a Mac, whose containers ps cannot list', async () => {
      expect(await runtime('Darwin').check()).toBe('Could not check container mounts')
    })
    it.each([
      ['docker', denied, 'containerd-shim-runc-v2'],
      ['podman', 'dial unix /run/podman/podman.sock: connect: permission denied', 'conmon'],
      ['nerdctl', 'dial unix /run/containerd/containerd.sock: connect: permission denied', 'containerd-shim'],
    ])('keeps when %s runs any container', async (cli, message, comm) => {
      const f = runtime('Linux', `${caller}; echo "102 ${comm}"`, cli, message)
      expect(await f.check()).toBe('A container may be using it')
    })
    it.each([
      ['failed ps', `${caller}; exit 1`],
      ['missing caller', 'echo "101 helper"'],
      ['incomplete row', `${caller}; echo "101"`],
    ])('keeps on incomplete process evidence: %s', async (_, running) => {
      const f = runtime('Linux', running)
      expect(await f.check()).toBe('Could not check container mounts')
    })
    it.each([
      'permission denied while trying to connect to the docker API at tcp://localhost:2375',
      'dial unix /var/run/docker.sock: connect: connection refused',
      'open /home/user/.docker/config.json: permission denied',
    ])('does not bypass other runtime errors: %s', async message => {
      const f = runtime('Linux', caller, 'docker', message)
      expect(await f.check()).toBe('Could not check container mounts')
    })
    it('checks running containers when the socket denies inspect after listing', async () => {
      const f = runtime('Linux', `${caller}; echo "102 conmon"`)
      f.command('docker', `if [ "$1" = ps ]; then echo abcd; else echo '${denied}' >&2; exit 1; fi`)
      expect(await f.check()).toBe('A container may be using it')
    })
    it('still checks bind mounts from other runtimes', async () => {
      const f = runtime('Linux')
      f.command('podman', `if [ "$1" = ps ]; then echo abcd; else echo '${JSON.stringify([{ Type: 'bind', Source: f.tree }])}'; fi`)
      expect(await f.check()).toMatch(/bind mount/i)
    })
  })
  it('keeps when the machine is offline or returns incomplete output', async () => {
    const f = fixture()
    f.ctx.exec = async () => { throw new Error('private') }
    expect(await f.check()).toMatch(/could not check processes/i)
    f.ctx.exec = async () => ({ code: 0, out: '', err: '' })
    expect(await f.check()).toMatch(/could not check processes/i)
  })
})
