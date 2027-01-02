// These modules run on the agent's machine. There is no shell eval, global
// profile change or long-running helper; failures leave the launch alone.
const owners = String.raw`import * as fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'

export const root = process.env.HOME + '/.cache/wherdr/session-cleanup'
const owners = root + '/owners'
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const read = path => fs.readFileSync(path, 'utf8')
const identity = path => {
  const s = fs.lstatSync(path, { bigint: true })
  return s.dev + ':' + s.ino
}
const privateDir = path => {
  const s = fs.lstatSync(path)
  return s.isDirectory() && s.uid === process.getuid() && !(s.mode & 0o077)
}
function put(path, value) {
  const tmp = path + '.' + randomUUID()
  fs.writeFileSync(tmp, value, { mode: 0o600, flag: 'wx' })
  fs.renameSync(tmp, path)
}
export function enabled() {
  try {
    const file = root + '/enabled'
    const stamp = fs.lstatSync(file)
    const age = Date.now() - stamp.mtimeMs
    if (!stamp.isFile() || age < -1 || age > 90000 || !privateDir(root) || fs.realpathSync(root) !== root) return
    const value = read(file)
    if (value.endsWith('\n') && uuid.test(value.slice(0, -1))) return value.slice(0, -1)
  } catch {}
}
export const tmpdir = id => '/tmp/wherdr-' + id + '/t'
function started(pid) {
  return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8', env: { LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500,
  }).trim()
}
// Worker threads get a fresh module instance. Only accept a live parent of
// this process and the registry's exact root session, never a sibling's id.
export function workerParent(generation, session) {
  if (!session || !privateDir(owners)) return
  const start = started(process.pid)
  for (const id of fs.readdirSync(owners)) {
    if (!uuid.test(id)) continue
    try {
      const dir = owners + '/' + id
      if (!privateDir(dir) || fs.existsSync(dir + '/ended')) continue
      const parent = JSON.parse(read(dir + '/owner.json'))
      if (parent.id === id && !parent.parent && parent.program === 'omp' && parent.session === session &&
          parent.generation === generation && parent.pid === process.pid && parent.start === start) return parent
    } catch {}
  }
}
export function create(generation, pid, program, session, agent, context) {
  if (!generation || generation !== enabled()) return
  const start = started(pid)
  if (!start) return
  const id = randomUUID()
  const owner = { id, generation, pid, start, program, session: session || id, agent, ...context }
  if (!fs.existsSync(owners)) fs.mkdirSync(owners, { mode: 0o700 })
  if (!privateDir(owners)) return
  const dir = owners + '/' + id
  const scratch = dir + '/scratch'
  const alias = '/tmp/wherdr-' + id
  fs.mkdirSync(dir, { mode: 0o700 })
  fs.mkdirSync(scratch, { mode: 0o700 })
  put(dir + '/scratch.id', identity(scratch))
  fs.mkdirSync(alias, { mode: 0o700 })
  fs.symlinkSync(scratch, alias + '/t')
  put(dir + '/alias.id', identity(alias))
  put(dir + '/owner.json', JSON.stringify(owner))
  return owner
}
export function end(owner) {
  try {
    if (!owner || enabled() !== owner.generation) return
    const dir = owners + '/' + owner.id
    if (privateDir(dir)) put(dir + '/ended', owner.id)
  } catch {}
}
export const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
export function notices(owner, show) {
  // Match the conversation itself (or the exact restored worker), not the
  // folder, the newest transcript, or another run of the same task.
  for (const id of fs.readdirSync(owners)) {
    if (id === owner.id || !uuid.test(id)) continue
    try {
      const dir = owners + '/' + id
      if (!privateDir(dir)) continue
      const cleared = fs.readdirSync(dir).filter(name => /^cleared-[a-f0-9-]+\.json$/.test(name))
      if (!cleared.length) continue
      const prior = JSON.parse(read(dir + '/owner.json'))
      if (prior.program !== owner.program || prior.generation !== owner.generation ||
        (prior.session !== owner.session && !(owner.run && prior.run === owner.run))) continue
      for (const name of cleared) {
        const tree = JSON.parse(read(dir + '/' + name))
        if (tree.owner !== id || fs.existsSync(tree.path)) continue
        const help = tree.branch ? ' Recreate it with: git -C ' + quote(tree.repo) +
          ' worktree add -- ' + quote(tree.path) + ' ' + quote(tree.branch) : ''
        show(('Wherdr cleared checkout ' + tree.path + '.' + help).replace(/[\x00-\x1f\x7f-\x9f]/g, '?'))
      }
    } catch {}
  }
}
`

const launch = String.raw`import { create, enabled, notices } from './owners.mjs'
try {
  const [pid, program, task, run, session, resumes] = process.argv.slice(2)
  const owner = create(enabled(), Number(pid), program, session, 'Main', {
    task: task || undefined, run: run || undefined, terminal: process.env.HC_TERMINAL_ID || undefined,
    resumes: resumes ? true : undefined,
  })
  if (owner) {
    process.stdout.write(owner.id)
    if (session) notices(owner, message => console.error(message))
  }
} catch {}
`

const extension = String.raw`import { create, enabled, end, notices, quote, root, tmpdir, workerParent } from './owners.mjs'

// Imported factories are rebound for each child. Never swap process.env around
// a tool call: siblings can issue commands at the same time in the same process.
let main
const launched = process.env.WHERDR_OMP_PID === String(process.pid) ||
  process.argv.includes('--extension=' + root + '/extension.mjs')
// The user may also load this extension from their omp settings: one record per agent.
const claimed = globalThis[Symbol.for('wherdr.session-cleanup')] ??= new Set()
export default function (pi) {
  const Registry = pi.pi.AgentRegistry
  const generation = enabled()
  if (!generation) return
  let owner, claim, unsubscribe, returned = false
  function finish() {
    unsubscribe?.()
    unsubscribe = undefined
    end(owner)
    claimed.delete(claim)
    claim = undefined
    if (main === owner) main = undefined
    owner = undefined
    returned = true
  }
  function start(_, ctx) {
    try {
      const session = ctx.sessionManager.getSessionId()
      const child = ctx.agent.kind === 'sub'
      if (owner && owner.session === session && owner.agent === ctx.agent.id) return
      if (owner) finish()
      const key = session + ' ' + ctx.agent.id
      if (!session || claimed.has(key)) return
      const context = launched ? {
        terminal: process.env.HC_TERMINAL_ID || undefined,
        task: process.env.WHERDR_OMP_TASK || undefined, run: process.env.WHERDR_OMP_RUN || undefined,
      } : { shell: process.env.HC_TERMINAL_ID || undefined }
      if (child) {
        const rootSession = Registry.global().get(ctx.agent.id)?.history?.rootSessionId
        const parent = main && (!rootSession || rootSession === main.session) ? main : workerParent(generation, rootSession)
        if (parent?.generation !== generation) return
        context.parent = parent.id
        context.task = parent.task
        context.run = parent.run
        context.terminal = parent.terminal
        context.shell = parent.shell
      }
      owner = create(generation, process.pid, 'omp', session, ctx.agent.id, context)
      if (!owner) return
      claimed.add(claim = key)
      returned = false
      if (!child) main = owner
      else {
        // An idle parent is not ended. For a *child*, the registry's run
        // finalizer changes running to idle even if its session stays parked.
        const file = ctx.sessionManager.getSessionFile()
        unsubscribe = Registry.global().onChange(({ type, ref }) => {
          if (type !== 'status_changed' || ref.kind !== 'sub' || ref.id !== owner?.agent) return
          if (file ? ref.sessionFile !== file : ref.session?.sessionManager?.getSessionId() !== session) return
          if (['idle', 'parked', 'aborted'].includes(ref.status)) finish()
        })
      }
      notices(owner, message => ctx.ui.notify(message, 'warning'))
    } catch {}
  }
  pi.on('session_start', start)
  pi.on('session_switch', start)
  pi.on('session_branch', start)
  pi.on('session_shutdown', finish)
  pi.on('agent_start', (event, ctx) => {
    if (returned && ctx.agent.kind === 'sub') start(event, ctx)
  })
  pi.on('tool_call', (event, ctx) => {
    if (event.toolName !== 'bash' || typeof event.input?.command !== 'string') return
    if (ctx.agent.kind === 'sub' && !owner) start(event, ctx)
    if (!owner || owner.agent !== ctx.agent.id || owner.session !== ctx.sessionManager.getSessionId() || enabled() !== generation) return
    const bin = quote(root + '/bin')
    const prefix = 'case ":$PATH:" in *:' + bin + ':*) ;; *) export PATH=' + bin + ':"$PATH";; esac; ' +
      // A task's agent keeps the temp folder of its task.
      'export WHERDR_SESSION_OWNER=' + quote(owner.id) + (owner.task ? '' : ' TMPDIR=' + quote(tmpdir(owner.id))) + '; '
    return { input: { ...event.input, command: prefix + event.input.command } }
  })
}
`

export const harnessFiles: Record<string, string> = {
  'owners.mjs': owners,
  'launch.mjs': launch,
  'extension.mjs': extension,
}
