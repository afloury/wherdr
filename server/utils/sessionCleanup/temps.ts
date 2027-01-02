import { posix } from 'node:path'
import type { CleanupItem } from '../../../shared/sessionCleanup'
import { MOUNTS_CLEAR } from '../pmRebuildable'
import type { CleanupContext } from './context'
import { processRefusal } from './process'
import type { Owner } from './records'

// Neither groupTargets nor KILL_SCRIPT is safe here: neighbours can belong to
// a different session, and a PID may be reused between discovery and TERM.
// Never send argv or environment values back through machine.exec.
const processes = String.raw`export LC_ALL=C
[ "$3" = list ] || session_allowed || exit 1
python3 -IS - "$@" <<'PY'
import os, signal, subprocess, sys
from os.path import basename
owner, parent, action, *target = sys.argv[1:]
marker = b'WHERDR_SESSION_OWNER=' + owner.encode()
mac = sys.platform == 'darwin'
if mac:
    import ctypes as c
    libc = c.CDLL(None, use_errno=True)
    size = int(subprocess.check_output(['sysctl', '-n', 'kern.argmax']))
    buf = c.create_string_buffer(size)
elif sys.platform != 'linux':
    sys.exit(1)

def evidence(pid):
    if mac:
        # KERN_PROCARGS2: argc, executable, padding, argv, environment.
        # ps -E flattens these fields and cannot prove a marker is in env.
        n = c.c_size_t(size)
        if libc.sysctl((c.c_int * 3)(1, 49, int(pid)), 3, buf, c.byref(n), None, 0):
            return
        data = buf.raw[:n.value]
        argc = int.from_bytes(data[:4], sys.byteorder)
        exe, _, rest = data[4:].partition(b'\0')
        fields = rest.lstrip(b'\0').split(b'\0')
        args, env = fields[:argc], fields[argc:]
        if b'' in env: env = env[:env.index(b'')]
        ticks = '0'
    else:
        root = '/proc/' + pid
        with open(root + '/environ', 'rb') as f:
            env = f.read().split(b'\0')
        if marker not in env: return
        with open(root + '/stat', 'rb') as f:
            ticks = f.read().rsplit(b') ', 1)[1].split()[19].decode()
        with open(root + '/cmdline', 'rb') as f:
            args = f.read().split(b'\0')[:-1]
        exe = os.readlink(os.fsencode(root + '/exe'))
    if marker not in env: return
    return ticks, basename(exe), args

def test(exe, args):
    if not args or any(a.startswith((b'--watch', b'--ui', b'--debug', b'--inspect', b'--pdb', b'--interactive')) or a == b'-i' for a in args):
        return False
    if exe in (b'node', b'nodejs'):
        if args[1:2] == [b'--test']: return True
        if len(args) < 3: return False
        entry = args[1]
        return (entry.endswith((b'/node_modules/.bin/vitest', b'/vitest/vitest.mjs')) and args[2] == b'run'
            or entry.endswith((b'/node_modules/.bin/playwright', b'/playwright/cli.js')) and args[2] == b'test'
            or entry.endswith((b'/node_modules/.bin/jest', b'/jest/bin/jest.js')) and b'--ci' in args[2:])
    if exe == b'python' or exe.startswith(b'python') and exe[6:].replace(b'.', b'').isdigit():
        return args[1:3] == [b'-m', b'pytest'] or len(args) > 1 and args[1].endswith(b'/bin/pytest')
    return exe in (b'bun', b'go', b'cargo') and args[1:2] == [b'test']

listing = ['-A'] if action == 'list' else ['-p', target[0]]
rows = subprocess.check_output(['ps', *listing, '-o', 'pid=,uid=,tty=,state=,lstart=']).splitlines()
if not rows: sys.exit(1)
for row in rows:
    pid, uid, tty, state, start = row.decode('ascii').split(None, 4)
    if int(uid) != os.getuid() or int(pid) <= 1 or pid == parent or state.startswith('Z'): continue
    try:
        if action == 'term' and not mac: fd = os.pidfd_open(int(pid))
        found = evidence(pid)
    except (FileNotFoundError, PermissionError, ProcessLookupError):
        continue
    if not found: continue
    ticks, exe, args = found
    identity = ticks + ':' + start
    eligible = tty in ('?', '??') and not state.startswith('T') and test(exe, args)
    if action == 'list':
        print('test' if eligible else 'keep', pid, identity)
    elif eligible and [pid, identity] == target:
        if mac:
            os.kill(int(pid), signal.SIGTERM)
        else:
            signal.pidfd_send_signal(fd, signal.SIGTERM)
        print('sent')
        sys.exit(0)
if action != 'list': sys.exit(1)
print('end')
PY`

// Pin the physical owner directory and scratch itself. Walk without following
// links, including on removal; never recursively remove a pathname from a log.
const scratch = String.raw`dir=$1 target=$1/owners/$2/scratch
keep() { printf '%s\n' "$1"; exit 3; }
${MOUNTS_CLEAR}
mounts_clear || exit 3
tmp=$(cd -P /tmp && pwd -P) || exit 1
dir=$tmp/wherdr-$2 target=$tmp/wherdr-$2
mounts_clear || exit 3
[ "$3" = inspect ] || session_allowed || exit 1
python3 -IS - "$@" "$tmp" <<'PY'
import os, stat, sys
root, owner, action, tmp = sys.argv[1:]
base = root + '/owners/' + owner
if os.path.realpath(base) != base: sys.exit(1)
flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
parent = os.open(base, flags)
def private(s):
    return s.st_uid == os.getuid() and stat.S_IMODE(s.st_mode) == 0o700
if not private(os.fstat(parent)): sys.exit(1)
def original(path, receipt):
    try:
        d = os.open(path, flags, dir_fd=parent)
    except FileNotFoundError:
        return None
    s = os.fstat(d)
    if not private(s): sys.exit(1)
    proof = os.open(receipt, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    r = os.fstat(proof)
    if not stat.S_ISREG(r.st_mode) or r.st_uid != os.getuid(): sys.exit(1)
    if os.read(proof, 128) != ('%d:%d' % (s.st_dev, s.st_ino)).encode(): sys.exit(1)
    return d
fd = original('scratch', 'scratch.id')
path = tmp + '/wherdr-' + owner
alias = original(path, 'alias.id')
if alias is not None:
    if os.listdir(alias) != ['t'] or os.readlink('t', dir_fd=alias) != base + '/scratch': sys.exit(1)
    if action == 'remove': sys.exit(1)
def fail(e): raise e
def walk(remove):
    for _, dirs, files, here in os.fwalk('.', topdown=not remove, onerror=fail, dir_fd=fd):
        if os.fstat(here).st_dev != s.st_dev: sys.exit(1)
        names = {name.lower() for name in dirs + files}
        if '.git' in names or {'head', 'objects', 'refs'} <= names:
            print('Contains another checkout')
            sys.exit(3)
        if remove:
            for name in files: os.unlink(name, dir_fd=here)
            for name in dirs:
                if stat.S_ISLNK(os.lstat(name, dir_fd=here).st_mode): os.unlink(name, dir_fd=here)
                else: os.rmdir(name, dir_fd=here)
if fd is not None:
    s = os.fstat(fd)
    walk(False)
if action == 'alias':
    if alias is None: sys.exit(1)
    os.unlink('t', dir_fd=alias)
    if not os.path.samestat(os.fstat(alias), os.lstat(path)): sys.exit(1)
    os.rmdir(path)
    print('ok')
    sys.exit(0)
if fd is None:
    print('absent' if alias is None else 'alias ' + path)
    sys.exit(0)
if action == 'remove':
    walk(True)
    if not os.path.samestat(s, os.lstat('scratch', dir_fd=parent)): sys.exit(1)
    os.rmdir('scratch', dir_fd=parent)
print('ok' if alias is None else 'ok ' + path)
PY`

export async function removeTemps(ctx: CleanupContext, owner: Owner): Promise<CleanupItem[]> {
  const items: CleanupItem[] = []
  const root = posix.join(ctx.home, '.cache/wherdr/session-cleanup')
  const path = `${root}/owners/${owner.id}/scratch`
  const keep = (reason: string) => [...items, { kind: 'scratch', name: `Temporary files · ${owner.program}`, status: 'kept', reason } satisfies CleanupItem]
  const unknown = 'Could not verify the private scratch folder'
  if (!ctx.home.startsWith('/') || /[\r\n\0]/.test(path) || !/^[a-f0-9-]{36}$/.test(owner.id)) return keep(unknown)
  try {
    const args = [owner.id, String(owner.pid)]
    const list = await ctx.exec(processes, [...args, 'list'], 20)
    const lines = list.out.trim().split('\n')
    if (list.code !== 0 || list.err || lines.pop() !== 'end') return keep('Could not inspect session processes')
    for (const line of lines) {
      const match = /^(test|keep) (\d+) (\d+:.+)$/.exec(line)
      if (!match) return keep('Could not inspect session processes')
      const [, mode, pid, start] = match
      let reason = 'Not a proven non-interactive test process', cleared = false
      if (mode === 'test') {
        if (!await ctx.canApply()) return keep('Session cleanup is no longer allowed')
        const result = await ctx.exec(processes, [...args, 'term', pid!, start!], 10)
        cleared = result.code === 0 && !result.err && result.out.trim() === 'sent'
        reason = cleared ? 'Sent TERM to a session test process' : 'Could not confirm the same test process'
      }
      items.push({ kind: 'process', name: `PID ${pid}`, status: cleared ? 'cleared' : 'kept', reason })
    }
    if (items.some(item => item.status === 'kept')) return keep('Session processes may still use this folder')
    const inspect = await ctx.exec(scratch, [root, owner.id, 'inspect'], 20)
    if (items.length) {
      const remaining = await ctx.exec(processes, [...args, 'list'], 20)
      if (remaining.code !== 0 || remaining.err || remaining.out.trim() !== 'end') {
        for (const item of items) {
          item.status = 'kept'
          item.reason = 'Could not confirm the test process stopped'
        }
        return keep('Session processes may still use this folder')
      }
    }
    if (inspect.code === 0 && !inspect.err && inspect.out.trim() === 'absent') return items
    const state = /^(ok|alias)(?: (\/[^\r\n]+))?$/.exec(inspect.out.trim())
    if (inspect.code !== 0 || inspect.err || !state) return keep(inspect.code === 3 && inspect.out ? inspect.out.trim() : unknown)
    const alias = state[2]
    if (state[1] === 'ok') {
      const busy = await ctx.inUse(path) || await processRefusal(ctx, path)
      if (busy) return keep(busy)
    }
    if (alias) {
      const logical = `/tmp/wherdr-${owner.id}`
      const busy = await ctx.inUse(alias) || (logical !== alias && await ctx.inUse(logical)) || await processRefusal(ctx, alias)
      if (busy) return keep(busy)
      if (!await ctx.canApply()) return keep('Session cleanup is no longer allowed')
      const removed = await ctx.exec(scratch, [root, owner.id, 'alias'], 20)
      if (removed.code !== 0 || removed.err || removed.out.trim() !== 'ok') return keep(unknown)
      if (state[1] === 'alias') return items
    }
    if (!await ctx.canApply()) return keep('Session cleanup is no longer allowed')
    const result = await ctx.exec(scratch, [root, owner.id, 'remove'], 20)
    if (result.code !== 0 || result.err || result.out.trim() !== 'ok') return keep(result.code === 3 && result.out ? result.out.trim() : unknown)
    items.push({ kind: 'scratch', name: path, status: 'cleared', reason: 'Removed private session scratch' })
    return items
  } catch { return keep(unknown) }
}
