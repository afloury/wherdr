// Keep the real command outside the recorder: a missing, corrupt or failing
// recorder must neither prevent execution nor cause a second invocation.
const relay = String.raw`const { spawn } = require('node:child_process')
const [file, tool, real, ...args] = process.argv.slice(1)
let proof, recorder
try {
  recorder = require(file)
  proof = recorder.before()
} catch { /* No evidence; still run the requested command. */ }
const capture = proof && tool === 'herdr'
const child = spawn(real, args, {
  stdio:['inherit', capture ? 'pipe' : 'inherit', 'inherit'],
  env: tool === 'herdr' ? {...process.env, WHERDR_HERDR_CREATE:'1'} :
    proof && tool === 'omp' ? {...process.env, WHERDR_OUTER_TREE:proof.path} : process.env,
})
let output = ''
if (capture) {
  const chunks = []
  let bytes = 0
  child.stdout.on('data', data => {
    bytes += data.length
    if (bytes <= 1024*1024) chunks.push(data)
    else proof = undefined
  })
  child.stdout.on('end', () => { if (proof) output = Buffer.concat(chunks).toString('utf8') })
  child.stdout.pipe(process.stdout, {end:false})
}
for (const signal of ['SIGINT','SIGTERM','SIGHUP','SIGQUIT','SIGPIPE']) {
  process.on(signal, () => child.kill(signal))
}
child.on('error', err => { process.exitCode = err.code === 'ENOENT' ? 127 : 126 })
child.on('close', (code, signal) => {
  if (signal) {
    process.removeAllListeners(signal)
    process.kill(process.pid, signal)
  } else if (code >= 0) {
    process.exitCode = code
    if (code === 0 && proof) recorder.save(proof, output).catch(() => { /* Do not change the command result. */ })
  }
})`

// Resolve the executable without changing PATH for hooks, scripts or agents.
// Ordinary commands exec directly, without starting a recorder or a subprocess.
const shim = `#!/bin/sh
tool=\${0##*/}
root=\${0%/bin/*}
rest=$PATH:
while [ -n "$rest" ]; do
  dir=\${rest%%:*}
  rest=\${rest#*:}
  real=\${dir:-.}/$tool
  [ -f "$real" ] && [ -x "$real" ] && ! [ "$real" -ef "$0" ] || continue
  case "$tool:$1:$2" in
    git:worktree:add|git:-*:*|herdr:worktree:create|omp:worktree:add)
      case " $* " in
        *' worktree add '*|*' worktree create '*)
          if [ -n "$WHERDR_SESSION_OWNER" ] && [ -z "$WHERDR_HERDR_CREATE" ] && [ -f "$root/enabled" ] &&
             [ -r "$root/record.cjs" ] && command -v node >/dev/null 2>&1; then
            exec node -e '${relay.replaceAll("'", "'\\''")}' -- "$root/record.cjs" "$tool" "$real" "$@"
          fi;;
      esac;;
  esac
  exec "$real" "$@"
done
printf '%s: command not found\\n' "$tool" >&2
exit 127
`

const recorder = String.raw`const fs = require('node:fs')
const { basename, dirname, isAbsolute, join } = require('node:path')
const { randomUUID } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const [tool, real, ...args] = process.argv.slice(2)
const owner = process.env.WHERDR_SESSION_OWNER
const root = __dirname
const folder = join(root, 'owners', owner)
const physical = fs.realpathSync.native
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
// Control characters, which the journal refuses, and names that are not UTF-8.
const unsupported = /[\x00-\x1f\uFFFD]/
function active() {
  if (!uuid.test(owner) || physical(folder) !== folder || fs.lstatSync(join(folder, 'ended'), {throwIfNoEntry:false})) return
  const flag = join(root, 'enabled')
  const stat = fs.lstatSync(flag)
  const age = Date.now() - stat.mtimeMs
  if (!stat.isFile() || age < -1 || age > 90000) return
  const file = join(folder, 'owner.json')
  if (!fs.lstatSync(file).isFile()) return
  const record = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (record.id === owner && uuid.test(record.generation) &&
      fs.readFileSync(flag, 'utf8') === record.generation + '\n') return record.generation
}
function git(cwd, ...argv) {
  return execFileSync(tool === 'git' ? real : 'git', ['-C', cwd, ...argv], {
    encoding:'utf8', stdio:['ignore','pipe','ignore'], timeout:3000,
  })
}
function common(cwd) {
  const value = git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir').slice(0,-1)
  return physical(value)
}
function identity(path) {
  const s = fs.lstatSync(path, {bigint:true})
  if (!s.isDirectory()) throw Error('not a physical directory')
  return s.dev + ':' + s.ino
}
function absolute(cwd, path) {
  return isAbsolute(path) ? path : cwd + '/' + path
}
// Where a missing path will be: its existing parent resolved (the session's own
// TMPDIR is a link), so that the result can be compared with this exact folder.
function destination(path) {
  const missing = []
  let dir = path.replace(/\/+$/, '')
  if (!dir || fs.lstatSync(dir, {throwIfNoEntry:false})) return
  do {
    missing.unshift(basename(dir))
    dir = dirname(dir)
  } while (!fs.lstatSync(dir, {throwIfNoEntry:false}))
  if (!missing.some(name => name === '.' || name === '..')) return join(physical(dir), ...missing)
}
// While a post-checkout hook runs, anyone can put another checkout in the place
// of the new one. Linux reports each registration created, removed or renamed,
// in order: a name seen once was created by the command and never replaced.
// Node watches every folder through one queue, so once a file written in the
// session's folder is reported, so is all that came before it.
function watch(db) {
  const dir = join(db,'worktrees'), seen = []
  // As Git does for a first checkout: a folder has to exist to be watched.
  fs.mkdirSync(dir, {recursive:true})
  // Left open, so that no other folder can take its identity.
  fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)
  const watched = identity(dir)
  let failed = false, reported
  const follow = (path, listener) => fs.watch(path, {persistent:false}, listener).on('error', () => { failed = true })
  follow(dir, (event, name) => { if (event === 'rename') seen.push(name) })
  follow(folder, (_, name) => reported?.(name))
  return async () => {
    const mark = '.' + randomUUID()
    await new Promise((done, fail) => {
      const timer = setTimeout(fail, 2000, Error('not reported'))
      reported = name => { if (name === mark) { clearTimeout(timer); done() } }
      fs.writeFileSync(join(folder, mark), '', {mode:0o600,flag:'wx'})
    }).finally(() => fs.rmSync(join(folder, mark), {force:true}))
    if (failed || identity(dir) !== watched) throw Error('not watched')
    return seen
  }
}
// macOS merges these reports. Without a hook, nothing runs between Git's own
// work, which locks the registration, and its end: only then compare the names.
function compare(db, cwd) {
  const list = () => {
    try { return fs.readdirSync(join(db,'worktrees')) } catch (e) { if (e.code === 'ENOENT') return []; throw e }
  }
  const settings = git(cwd,'config','--list','--name-only').toLowerCase().split('\n')
  if (args.some(arg => arg.startsWith('-c') || arg.startsWith('--config-env')) ||
      settings.some(key => key === 'core.hookspath' || key.startsWith('hook.')) ||
      fs.lstatSync(join(db,'hooks/post-checkout'), {throwIfNoEntry:false})) return
  const names = new Set(list())
  return async () => list().filter(name => !names.has(name))
}
// Git names a registration after its folder, adding a number when that is taken.
async function original(proof, path, admin) {
  const plain = name => name.replace(/[^A-Za-z0-9]+/g, '-')
  const name = plain(basename(path).replace(/(?:\.lock)+$/, ''))
  const changed = (await proof.changes()).filter(entry => plain(entry).startsWith(name) && /^\d*$/.test(plain(entry).slice(name.length)))
  return changed.length === 1 && changed[0] === basename(admin)
}
function evidence(generation, cwd, requested) {
  const db = common(cwd), path = requested && destination(requested)
  if ((requested && !path) || (path && process.env.WHERDR_OUTER_TREE === path)) return
  const changes = process.platform === 'linux' ? watch(db) : compare(db, cwd)
  return changes && {generation, common:db, changes, requested, path}
}
// Do not infer the destination from a repository diff. Only interpret known
// options, and only accept a genuinely missing path (not even an empty dir).
function before() {
  const generation = active()
  if (!generation || process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_COMMON_DIR ||
      args.some(arg => unsupported.test(arg))) return
  if (tool === 'herdr') {
    const option = name => {
      const at = args.findIndex(a => a === name || a.startsWith(name + '='))
      return at < 0 ? undefined : args[at] === name ? args[at+1] : args[at].slice(name.length + 1)
    }
    const path = option('--path')
    if (path !== undefined && !isAbsolute(path)) return
    return evidence(generation, physical(absolute(process.cwd(), option('--cwd') ?? '.')), path)
  }
  let cwd = process.cwd(), i = 0
  if (tool === 'git') {
    while (args[i] !== 'worktree') {
      const flag = args[i++]
      if (flag === '-C' || flag?.startsWith('-C')) {
        const dir = flag.slice(2) || args[i++]
        if (dir) cwd = physical(absolute(cwd, dir))
      } else if (flag === '-c' || flag === '--config-env') i++
      else if (!/^(?:-c.+|--config-env=.+|--no-pager|-P|--no-optional-locks)$/.test(flag)) return
    }
  }
  if (args[i++] !== 'worktree' || args[i++] !== 'add') return
  let positional = false, dest
  for (; i < args.length; i++) {
    const arg = args[i]
    if (positional || !arg.startsWith('-')) { dest ??= arg; continue }
    if (arg === '--') positional = true
    else if (tool === 'omp' && ['-C','--cwd'].includes(arg)) cwd = physical(args[++i])
    else if (tool === 'omp' && arg.startsWith('--cwd=')) cwd = physical(arg.slice(6))
    else if (/^-[qf]*[bB]$/.test(arg) || ['--reason','--branch','--force-branch'].includes(arg)) i++
    else if (!/^(?:-[qf]*[bB].+|-[dqf]+|--(?:detach|quiet|force|lock|json|orphan|(?:no-)?(?:checkout|track|guess-remote|relative-paths))|--(?:branch|force-branch|reason|track)=.+)$/.test(arg)) return
  }
  if (dest) return evidence(generation, cwd, absolute(cwd, dest))
}
async function save(proof, output) {
  let {path, requested} = proof, workspace, created, rootPane
  if (tool === 'herdr') {
    const result = JSON.parse(output).result
    if (result.type !== 'worktree_created') return
    created = result.worktree
    workspace = result.workspace.workspace_id
    requested = created.path
    const linked = result.workspace.worktree
    if (typeof workspace !== 'string' || !/^[\w-]+$/.test(workspace) || !isAbsolute(requested) ||
        (created.open_workspace_id != null
          ? created.open_workspace_id !== workspace
          : linked?.checkout_path !== requested || linked.is_linked_worktree !== true) ||
        created.is_linked_worktree !== true ||
        created.is_prunable !== false || created.is_bare !== false || created.is_detached !== false) return
    const p = result.root_pane
    if (p?.workspace_id === workspace && p.cwd === requested && p.agent_status === 'unknown' &&
        [p.pane_id,p.terminal_id,p.tab_id].every(v => typeof v === 'string' && v) &&
        Number.isSafeInteger(p.revision) && p.revision >= 0) {
      rootPane = {pane:p.pane_id,terminal:p.terminal_id,tab:p.tab_id,revision:p.revision}
    }
  }
  path ??= physical(requested)
  if (physical(path) !== path || physical(requested) !== path) return
  const dirId = identity(path)
  const db = common(path), repo = dirname(db)
  if (db !== join(repo,'.git') || proof.common !== db || path === repo || [repo,path].some(p => unsupported.test(p))) return
  const admin = git(path,'rev-parse','--absolute-git-dir').slice(0,-1)
  if (dirname(admin) !== join(db,'worktrees') || physical(admin) !== admin || !await original(proof, path, admin)) return
  const adminId = identity(admin)
  const entries = git(repo,'worktree','list','--porcelain','-z').split('\0\0')
  const trees = entries.filter(entry => entry.startsWith('worktree ' + path + '\0'))
  if (trees.length !== 1 || !entries[0].startsWith('worktree ' + repo + '\0')) return
  const fields = trees[0].split('\0')
  const branch = fields.includes('detached') ? '' : fields.find(f => f.startsWith('branch refs/heads/'))?.slice(18)
  if (branch === undefined || (created && created.branch !== branch) ||
      dirId !== identity(path) || adminId !== identity(admin) || active() !== proof.generation) return
  const id = randomUUID(), file = join(folder,'tree-' + id + '.json')
  const receipt = {id,owner,repo,path,branch,identity:dirId + ':' + adminId,workspace,rootPane}
  // A later checkout at the same path can reuse both inode numbers. Git
  // removes this witness with the registration, never with a branch switch.
  fs.writeFileSync(join(admin,'wherdr-owner'),owner + ':' + id,{mode:0o600,flag:'wx'})
  // Still the same one now that it carries the witness: a replacement has none.
  if (!await original(proof, path, admin) || dirId !== identity(path) || adminId !== identity(admin)) return
  fs.writeFileSync(file + '.tmp', JSON.stringify(receipt), {mode:0o600,flag:'wx'})
  fs.renameSync(file + '.tmp', file)
}
module.exports = {before, save}
`

export const wrapperFiles: Record<string, string> = {
  'bin/git': shim,
  'bin/herdr': shim,
  'bin/omp': shim,
  'record.cjs': recorder,
}
