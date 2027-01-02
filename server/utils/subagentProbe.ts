import type { Subagent } from '../../shared/types'
import { agyProbe } from './agySubagents'
import { codexProbe } from './codexSubagents'

// One read on the machine for all its panes. No agent prompts, process argv,
// database paths or transcripts cross the machine boundary.
export const subagentProbe = String.raw`
import datetime, json, os, re, shutil, sqlite3, subprocess, sys, time
from pathlib import Path
from functools import lru_cache
home = Path.home()
os.environ['LC_ALL'] = 'C'
requests = json.load(sys.stdin)
scan_started = time.time()
procs = {}
children = {}
for row in subprocess.check_output(['ps','-U',str(os.getuid()),'-o','pid=,ppid=,lstart=,comm='], text=True, errors='replace').splitlines():
    match = re.match(r'\s*(\d+)\s+(\d+)\s+(.{24})\s+(.+)', row)
    if match:
        pid, parent = map(int, match.group(1,2))
        procs[pid] = (parent, match[3], os.path.basename(match[4]))
        children.setdefault(parent, []).append(pid)

def tree(pid):
    found, todo = set(), [pid]
    while todo:
        q = todo.pop()
        if q not in found and q in procs:
            found.add(q)
            todo.extend(children.get(q, ()))
    return found

@lru_cache(None)
def files(pid):
    paths = set()
    if sys.platform == 'darwin':
        out = subprocess.check_output(['lsof','-nP','-Fn','-p',str(pid)], text=True, errors='replace', timeout=2)
        return {s[1:] for s in out.splitlines() if s.startswith('n/')}
    else:
        for fd in Path('/proc', str(pid), 'fd').iterdir():
            try: paths.add(os.readlink(fd))
            except FileNotFoundError: pass
    return paths

# The kernel uses the mount's device, not a subvolume's st_dev on Btrfs.
@lru_cache(None)
def lock_table():
    mounts = {s[0]:tuple(map(int, s[2].split(':'))) for s in
              (line.split() for line in Path('/proc/self/mountinfo').read_text().splitlines())}
    owners = {}
    for line in Path('/proc/locks').read_text().splitlines():
        row = line.split()
        if row[1:4] == ['FLOCK','ADVISORY','WRITE']:
            major, minor, ino = row[5].split(':')
            owners[(int(major,16), int(minor,16), int(ino))] = int(row[4])
    return mounts, owners

@lru_cache(None)
def lock_owner(path):
    mounts, owners = lock_table()
    try: fd = os.open(path, os.O_PATH | os.O_NOFOLLOW)
    except FileNotFoundError: return None
    try:
        info = Path('/proc/self/fdinfo', str(fd)).read_text()
        mount = re.search(r'^mnt_id:\s+(\d+)', info, re.M)[1]
        return owners.get((*mounts[mount], os.fstat(fd).st_ino))
    finally: os.close(fd)

def locked(pid, path):
    if sys.platform == 'darwin':
        # Darwin lsof reports an open descriptor but leaves its lock field blank.
        # F_GETLK asks whether a read would conflict; it takes no lock.
        import fcntl, struct
        if os.path.realpath(path) not in files(pid): return False
        with open(path, 'rb') as f:
            query = struct.pack('qqihh', 0, 0, 0, fcntl.F_RDLCK, 0)
            return struct.unpack('qqihh', fcntl.fcntl(f, fcntl.F_GETLK, query))[3] == fcntl.F_WRLCK
    return lock_owner(str(path)) == pid

def db(path):
    wal, shm = (Path(str(path)+suffix).exists() for suffix in ('-wal','-shm'))
    if wal != shm: raise OSError('Changing database')
    uri = Path(path).as_uri()+'?mode=ro'+('' if wal else '&immutable=1')
    con = sqlite3.connect(uri, uri=True, timeout=0.1)
    con.row_factory = sqlite3.Row
    return con

${codexProbe}
${agyProbe}

# Only remove our private launch directories, and only after a successful
# process inventory. A crash needs no final message from the reporter.
dirs = {}
for d in (home/'.cache/wherdr/agents').glob('*'):
    if not re.fullmatch(r'[1-9]\d*\.[a-zA-Z0-9]{8}', d.name) or d.is_symlink(): continue
    try:
        pid = int(d.name.split('.')[0])
        start = (d/'owner').read_text().strip()
        if not start: continue
        if pid in procs and procs[pid][1] == start: dirs[pid] = d
        elif os.getpid() in procs and (d/'owner').stat().st_mtime < scan_started:
            # A partial ps listing must never remove a live launch.
            try: os.kill(pid, 0)
            except ProcessLookupError: shutil.rmtree(d)
    except OSError: pass

def read(p):
    pid = p['pid']
    if pid not in procs: return False
    if p['program'] == 'codex': return codex(p)
    if p['program'] == 'agy': return agy(p)
    if pid not in dirs: return False
    with (dirs[pid]/'snapshot.json').open() as f: data = json.loads(f.read(262145))
    if 0 <= time.time()*1000 - data['at'] < 8000:
        keys = ('id','parentId','name','activity','model','startedAt','running')
        return {'agents': [{k:a[k] for k in keys if k in a} for a in data['agents']]}
    return False

results = []
for p in requests:
    try: results.append(read(p))
    except (OSError, ValueError, TypeError, KeyError, IndexError, sqlite3.Error, subprocess.SubprocessError):
        results.append(None if p['program'] in ('codex','agy') else False)
print(json.dumps(results, allow_nan=False))
`

type Input = { pid: number, program: string, cwd: string | null, title: string | null, root: string | null, seen?: Record<string, unknown> }
type Result = { agents: Subagent[] | null, root?: string, seen?: Record<string, unknown> }
type Call = <T>(method: string, params: object, timeout: number) => Promise<T>

export async function readSubagents(on: string, inputs: Input[], call: Call) {
  const r = await call<{ code: number, stdout: string }>('machine.exec', {
    argv: ['python3', '-IS', '-c', subagentProbe], ...(on ? { on } : {}), timeout: 4,
    input: Buffer.from(JSON.stringify(inputs)).toString('base64'),
  }, 5000)
  if (r.code !== 0) throw new Error('Sub-agent reader unavailable')
  const results: (Result | null | false)[] = JSON.parse(Buffer.from(r.stdout, 'base64').toString())
  return results.map(result => {
    if (result === false) return undefined
    if (!result || result.agents === null) return result
    const agents = result.agents
    if (!Array.isArray(agents) || !agents.every(a => a && typeof a.id === 'string' && typeof a.name === 'string'
      && typeof a.running === 'boolean' && Number.isFinite(a.startedAt) && [a.model, a.parentId, a.activity].every(s => s == null || typeof s === 'string'))
      || new Set(agents.map(a => a.id)).size !== agents.length) return null
    return result
  })
}
