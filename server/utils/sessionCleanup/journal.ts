import type { Checkout, Observation, Owner } from './records'

// No login shell or global Git configuration. The helpers live beside the
// existing per-launch reporters and never run as a background daemon.
export const ROOT = '$HOME/.cache/wherdr/session-cleanup'
export const INSTALL = `umask 077
root="${ROOT}"
mkdir -p "$root" && cd -P "$root" && [ "$(pwd -P)" = "$root" ] || exit 1
exec node -e '
const fs = require("node:fs")
const privateDir = d => {
  fs.mkdirSync(d, {recursive:true, mode:0o700})
  const s = fs.lstatSync(d)
  if (!s.isDirectory() || s.uid !== process.getuid() || (s.mode & 0o077)) process.exit(1)
}
for (const d of [".", "bin", "owners"]) privateDir(d)
const {files, generation} = JSON.parse(fs.readFileSync(0,"utf8"))
for (const [file, content] of Object.entries({...files, enabled:generation+"\\n"})) {
  if (!/^(bin\\/)?[a-zA-Z0-9._-]+$/.test(file) || file.startsWith(".")) process.exit(1)
  const temp = file+"."+process.pid+".new"
  fs.writeFileSync(temp, content, {flag:"wx",mode:file.startsWith("bin/") ? 0o700 : 0o600})
  fs.renameSync(temp,file)
}'`

export const DISABLE = `root="${ROOT}"
[ -d "$root" ] || exit 0
cd -P "$root" && [ "$(pwd -P)" = "$root" ] || exit 1
[ "$(cat enabled)" != "$1" ] || rm -f enabled`

// Check the lease again on the target, immediately before each mutation.
export const SESSION_ALLOWED = `session_allowed() {
  (cd -P "${ROOT}" && [ "$(pwd -P)" = "${ROOT}" ] &&
    [ ! -L enabled ] && [ "$(cat enabled)" = "$whr_generation" ] &&
    [ ! -L owners ] && [ ! -L "owners/$whr_owner" ] &&
    [ ! -L "owners/$whr_owner/owner.json" ] &&
    [ -f "owners/$whr_owner/owner.json" ] &&
    perl -e 'exit(time - (stat "enabled")[9] > 90)' )
}`

export const JOURNAL = String.raw`const fs = require('node:fs'), cp = require('node:child_process')
const [generation, action, id, tree] = process.argv.slice(2)
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
function check(ok) { if (!ok) throw new Error('Invalid session record') }
function stat(file) {
  const s = fs.lstatSync(file)
  check(s.uid === process.getuid() && !s.isSymbolicLink() && !(s.mode & 0o022))
  return s
}
function text(file) {
  const s = stat(file)
  check(s.isFile() && s.size < 65536)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try { return fs.readFileSync(fd, 'utf8') } finally { fs.closeSync(fd) }
}
const cutoff = Date.now() - 30 * 86400000
const receipt = /^(tree|cleared)-([a-f0-9-]+)\.json$/
function finish(dir, name, files, done) {
  if (files.some(f => f.startsWith('cleared-') && uuid.test(receipt.exec(f)?.[2]))) {
    if (!done) fs.writeFileSync(dir+'/done', name, {flag:'wx',mode:0o600})
    if (files.includes('temps') && fs.lstatSync(dir+'/temps').isFile() && text(dir+'/temps') === name)
      fs.unlinkSync(dir+'/temps')
  } else retire(dir, name, files)
}
function retire(dir, name, files) {
  // Only unlink our own regular records. Never walk scratch, resolve a
  // checkout path, or recursively remove a folder with unknown contents.
  for (const file of files) {
    const match = receipt.exec(file)
    if (!['ended','temps','done','scratch.id','alias.id'].includes(file) && !(match && uuid.test(match[2]))) continue
    const path = dir+'/'+file
    const s = fs.lstatSync(path)
    if (!s.isFile() || s.uid !== process.getuid() || s.mode & 0o022 || s.size >= 65536) continue
    const value = text(path)
    if (match) {
      let t
      try { t = JSON.parse(value) } catch { continue }
      if (t?.id !== match[2] || t.owner !== name) continue
    } else if (file.endsWith('.id') ? !/^\d+:\d+$/.test(value) : value !== name) continue
    fs.unlinkSync(path)
  }
  fs.unlinkSync(dir+'/owner.json')
  try { fs.rmdirSync(dir) } catch (e) { if (e.code !== 'ENOTEMPTY' && e.code !== 'EEXIST') throw e }
}
check(uuid.test(generation) && text('enabled').trim() === generation && stat('owners').isDirectory())
if (action === 'list') {
  const now = new Date()
  fs.utimesSync('enabled', now, now)
}
const rows = []
function session(name) {
  const dir = 'owners/'+name
  const folder = fs.lstatSync(dir, {throwIfNoEntry:false})
  if (!folder?.isDirectory() || folder.uid !== process.getuid() || folder.mode & 0o022) return
  const done = fs.lstatSync(dir+'/done', {throwIfNoEntry:false})
  // Prior versions left temps alongside done. Classify those once, then
  // only stat the markers until the resume window closes.
  if (done && (!done.isFile() || action !== 'list' ||
      (done.mtimeMs > cutoff && !fs.lstatSync(dir+'/temps', {throwIfNoEntry:false})))) return
  const record = fs.lstatSync(dir+'/owner.json', {throwIfNoEntry:false})
  if (!record?.isFile()) return
  const owner = JSON.parse(text(dir+'/owner.json'))
  check(owner.id === name && uuid.test(owner.generation) && Number.isSafeInteger(owner.pid) && owner.pid > 1 && owner.start && owner.session && owner.agent)
  const files = fs.readdirSync(dir)
  if (done || owner.generation !== generation) {
    // Old generations never become actionable again, even with open trees.
    if (action === 'list') {
      if ((done ?? record).mtimeMs <= cutoff) retire(dir, name, files)
      else finish(dir, name, files, done)
    }
    return
  }
  const read = f => {
    const t = JSON.parse(text(dir+'/'+f))
    check(uuid.test(t.id) && f === 'tree-'+t.id+'.json' && t.owner === name && /^\d+:\d+:\d+:\d+$/.test(t.identity))
    check([t.repo,t.path].every(p => typeof p === 'string' && p.startsWith('/') && p !== '/' && !/[\x00-\x1f]/.test(p)))
    check(typeof t.branch === 'string' && (t.workspace === undefined || typeof t.workspace === 'string'))
    return t
  }
  const receipts = files.filter(f => f.startsWith('tree-') && f.endsWith('.json'))
  let trees = [], ended = false, unreadable
  try {
    trees = receipts.map(read)
    ended = files.includes('ended') && text(dir+'/ended').trim() === name
  } catch (e) {
    if (action !== 'list') throw e
    // Still listed: it may have taken up the conversation of another session.
    trees = []
    unreadable = true
  }
  if (action === 'clear' || action === 'forget') {
    check(trees.some(t => t.id === tree))
    const path = dir+'/tree-'+tree+'.json'
    // Only a removal by wherdr should leave a notice for the next session.
    if (action === 'forget') fs.unlinkSync(path)
    else fs.renameSync(path,dir+'/cleared-'+tree+'.json')
  } else if (action === 'done') {
    check(!trees.length && files.includes('temps'))
    finish(dir, name, files, done)
  } else if (action === 'temps') {
    fs.writeFileSync(dir+'/temps',name,{flag:'wx',mode:0o600})
  } else {
    rows.push({owner,ended,trees,tempsDone:files.includes('temps'),unreadable})
  }
}
if (id) {
  if (uuid.test(id)) session(id)
} else for (const name of fs.readdirSync('owners')) {
  // One damaged record keeps its own session's files, never the other sessions'.
  if (uuid.test(name)) try { session(name) } catch {}
}
if (rows.length) {
  const ps = cp.execFileSync('ps',['-A','-o','pid=,lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C'}})
  const starts = new Map(ps.trim().split('\n').map(line => {
    const match = line.trim().match(/^(\d+)\s+(.+)$/)
    check(match)
    return [Number(match[1]),match[2].trim()]
  }))
  check(starts.has(process.pid))
  for (const row of rows) row.alive = starts.get(row.owner.pid) === row.owner.start
}
console.log(JSON.stringify({home:process.env.HOME,rows}))`

export const READ = `cd -P "${ROOT}" && [ "$(pwd -P)" = "${ROOT}" ] && [ ! -L journal.cjs ] || exit 1
exec node journal.cjs "$@"`

export interface Journal { home: string, rows: Observation[] }
export interface RemoteJournal {
  read: () => Promise<Journal>
  mark: (owner: Owner, action: 'clear' | 'forget' | 'temps' | 'done', tree?: Checkout) => Promise<void>
}
