import { join, posix } from 'node:path'
import type { CoreTerminal } from '../../../shared/coreInventory'
import { shareOf } from '../pmDeps'
import { cloneOn, isGitBranch } from '../../../shared/pm/project'
import { CoreError } from '../core'
import { machineOn, PATH_SETUP } from '../coreCreate'
import { DATA_DIR } from '../env'
import { HerdrError } from '../herdr'
import { exec, type PmLaunchDeps } from '../pmLaunch'
import { activityRefusal, terminalPids } from './activity'
import { removeCheckout } from './checkouts'
import { createSessionCleanup, type CleanupEngine, type MachineCleanup } from './engine'
import { harnessFiles } from './harness'
import { DISABLE, INSTALL, JOURNAL, READ, SESSION_ALLOWED, type Journal } from './journal'
import { removeTemps } from './temps'
import { wrapperFiles } from './wrappers'

let shared: CleanupEngine | undefined
const cleanup = () => shared ??= createSessionCleanup(join(DATA_DIR, 'session-cleanup.json'))
const installed = new Map<string, string>()
const reading = new Set<string>()

function remote(deps: PmLaunchDeps, key: string, generation: string): MachineCleanup {
  const run = (script: string, args: string[], timeout = 30, input?: string) => {
    if (cleanup().generation() !== generation) throw new Error('Cleanup switched off')
    const { on } = machineOn(deps, key)
    return exec(deps, on, `${PATH_SETUP}\nexec nice -n 10 sh -c "$@"`, [script, 'sh', ...args], input, timeout)
  }
  return {
    key,
    async read() {
      if (installed.get(key) !== generation) {
        const files = { ...harnessFiles, ...wrapperFiles, 'journal.cjs': JOURNAL }
        const result = await run(INSTALL, [], 15, JSON.stringify({ files, generation }))
        if (result.code !== 0) throw new Error('Could not install session helpers')
        if (cleanup().generation() !== generation) {
          await exec(deps, machineOn(deps, key).on, DISABLE, [generation])
          throw new Error('Cleanup switched off')
        }
        installed.set(key, generation)
      }
      const result = await run(READ, [generation, 'list'], 10)
      if (result.code !== 0 || result.err) throw new Error('Could not read the session journal')
      const journal: Journal = JSON.parse(result.out)
      if (!journal.home.startsWith('/') || !Array.isArray(journal.rows)) throw new Error('Invalid session journal')
      return journal
    },
    async mark(owner, action, tree) {
      const result = await run(READ, [generation, action, owner.id, ...(tree ? [tree.id] : [])], 10)
      if (result.code !== 0) throw new Error('Could not retire a session receipt')
    },
    async evidence(owner) {
      const { on } = machineOn(deps, key)
      let terminalExpired = false
      const address = owner.terminal ?? owner.shell
      const terminal = address && await deps.call<CoreTerminal>('terminal.get', {
        terminal: (on ? `${on}/` : '') + posix.basename(address),
      }, 8000).catch((e: unknown) => {
        if (!(e instanceof CoreError && e.kind === 'not_found')) throw e
        terminalExpired = true
        return undefined
      })
      const board = owner.run || owner.task || (owner.terminal && terminal && terminal.labels?.['wherdr.task'])
      if (board && !owner.task && !owner.run) throw new Error('Missing task association')
      return { terminal: terminal || undefined, terminalExpired, online: true, tasks: board ? await deps.store.tasks() : [], runs: board ? await deps.store.runs() : [] }
    },
    context(owner) {
      return {
        ownerPid: owner.pid,
        async terminalPids() {
          const { on } = machineOn(deps, key)
          return terminalPids(deps, on)
        },
        exec: (script, args, timeout) => run(`whr_generation=$1 whr_owner=$2; shift 2\n${SESSION_ALLOWED}\nsession_allowed || exit 1\n${script}`, [generation, owner.id, ...args], timeout),
        inUse: (path, workspace, root) => activityRefusal(deps, machineOn(deps, key).on, key, path, workspace, root),
      }
    },
    temps: removeTemps,
    async checkout(ctx, tree) {
      const branches = new Set<string>()
      const rebuildable = new Set<string>()
      for (const p of await deps.store.projects()) {
        if (p.git === false || cloneOn(p, key, ctx.home) !== tree.repo) continue
        const w = await deps.store.workflow(p.key)
        if (w) for (const folder of shareOf(w.worktree ?? {})) rebuildable.add(folder)
        for (const b of [p.base, ...(w?.guards?.protected ?? []), ...(w?.workspaceGuards?.protected ?? [])]) if (b && isGitBranch(b)) branches.add(b)
      }
      return removeCheckout({ ...ctx, rebuildable: [...rebuildable] }, tree, branches.size ? [...branches] : ['main', 'staging'])
    },
  }
}

// The short poll carries only lifecycle receipts, never a disk or repo scan.
// Keep renewing the lease while a slow PR check is in progress.
export async function sessionTick(deps: PmLaunchDeps) {
  const engine = cleanup(), generation = engine.generation()
  if (!generation) return
  const machines = deps.machines().filter(m => !m.session)
  for (const key of installed.keys()) if (!machines.some(m => m.key === key && m.status === 'online')) {
    installed.delete(key)
    engine.disconnected(key)
  }
  await Promise.all(machines.map(async m => {
    if (m.status !== 'online' || reading.has(m.key)) return
    reading.add(m.key)
    const machine = remote(deps, m.key, generation)
    try {
      const journal = await machine.read()
      void engine.observe(machine, generation, journal).catch(() => engine.disconnected(m.key))
    } catch {
      installed.delete(m.key)
      engine.disconnected(m.key)
    } finally { reading.delete(m.key) }
  }))
}

export function sessionSettings() { return cleanup().view() }

export async function setSessionCleanup(deps: PmLaunchDeps, enabled: unknown) {
  if (typeof enabled !== 'boolean') throw new HerdrError('bad_input', 'Choose whether to clean up ended sessions')
  const engine = cleanup(), previous = engine.generation()
  engine.toggle(enabled)
  if (!enabled && previous) {
    installed.clear()
    await Promise.all(deps.machines().filter(m => m.status === 'online' && !m.session).map(async m => {
      try { await exec(deps, machineOn(deps, m.key).on, DISABLE, [previous], undefined, 8) }
      catch { /* An offline helper's short lease expires independently. */ }
    }))
  } else if (enabled) await sessionTick(deps)
  return engine.view()
}
