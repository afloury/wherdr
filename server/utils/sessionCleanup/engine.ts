import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { writeJsonAtomicSync } from '../atomicWrite'
import type { CleanupItem, SessionCleanup } from '../../../shared/sessionCleanup'
import type { CleanupContext } from './context'
import type { Journal, RemoteJournal } from './journal'
import { endRefusal, mayResume, type Evidence } from './lifecycle'
import type { Checkout, Observation, Owner } from './records'

interface Pending {
  machine: string
  owner: string
  items: SessionCleanup['kept']
  notes: string[]
}
interface State { generation: string, pending: Pending[] }
export interface MachineCleanup extends RemoteJournal {
  key: string
  evidence: (owner: Owner) => Promise<Pick<Evidence, 'terminal' | 'terminalExpired' | 'tasks' | 'runs' | 'online'>>
  context: (owner: Owner, home: string) => Pick<CleanupContext, 'exec' | 'inUse' | 'ownerPid' | 'terminalPids'>
  temps: (ctx: CleanupContext, owner: Owner) => Promise<CleanupItem[]>
  checkout: (ctx: CleanupContext, tree: Checkout) => Promise<CleanupItem>
}

export interface CleanupEngine {
  generation: () => string
  toggle: (enabled: boolean) => void
  view: () => SessionCleanup
  disconnected: (key: string) => void
  observe: (machine: MachineCleanup, generation: string, journal: Journal) => Promise<void>
}
// A single server owns the file. Only a switch transition changes generation;
// a restart forgets observations of live PIDs, never consent or pending exits.
export function createSessionCleanup(file: string, now = Date.now): CleanupEngine {
  let state: State
  try {
    state = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(state.pending) || typeof state.generation !== 'string') throw new Error('Invalid cleanup state')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    state = { generation: '', pending: [] }
  }
  const watching = new Map<string, Map<string, number>>()
  const running = new Set<string>()
  const retry = new Map<string, number>()
  function save(next: State) {
    writeJsonAtomicSync(file, next)
    state = next
  }
  function toggle(on: boolean) {
    if (on === !!state.generation) return
    save({ generation: on ? randomUUID() : '', pending: [] })
    watching.clear()
    retry.clear()
  }
  const disconnected = (key: string) => { watching.delete(key) }
  const view = (): SessionCleanup => ({ enabled: !!state.generation, kept: state.pending.flatMap(p => p.items) })

  async function observe(machine: MachineCleanup, generation: string, journal: Journal) {
    if (!generation || state.generation !== generation) return
    const { key } = machine
    const prior = watching.get(key)
    const live = new Map<string, number>()
    const time = now()
    for (const { owner, alive } of journal.rows) if (alive) live.set(owner.id, time)
    watching.set(key, live)
    for (const row of journal.rows) {
      const { owner } = row
      const id = owner.id
      if (owner.generation !== generation || running.has(id) || (retry.get(id) ?? 0) > time) continue
      if (row.alive && !(row.ended && owner.parent && row.trees.length)) continue
      const previous = state.pending.find(p => p.machine === key && p.owner === id)
      const seen = prior?.get(id)
      const exited = !!previous || (seen !== undefined && time - seen < 60_000 && !row.alive)
      if (!row.ended && !exited && !owner.terminal) continue
      running.add(id)
      try {
        await finish(machine, row, journal, exited, previous)
      } catch {
        // Never reinterpret a failed read as absence or a successful removal.
        if (state.generation === generation) retry.set(id, now() + 30_000)
      } finally { running.delete(id) }
    }
  }

  async function finish(machine: MachineCleanup, row: Observation, journal: Journal, observedExit: boolean, previous?: Pending) {
    const { owner } = row
    const { id, generation } = owner
    const { key } = machine
    async function refusal(current: Observation, rows: Observation[]) {
      const evidence = await machine.evidence(owner)
      const resumed = rows.some(r => mayResume(owner, r))
      return endRefusal(current, { ...evidence, generation: state.generation, machine: key, resumed, observedExit, confirmedEnd: !!previous })
    }
    if (await refusal(row, journal.rows) || state.generation !== generation || !watching.has(key)) return
    // Persist the confirmed end before the first destructive step. A crash or
    // connection loss during one item leaves the other receipts retryable.
    const pending: Pending = previous ?? { machine: key, owner: id, items: [], notes: [] }
    if (!previous) save({ generation, pending: [...state.pending, pending] })
    const notes = new Set<string>()
    const items: Pending['items'] = []
    let tree: Checkout | undefined
    const ctx: CleanupContext = {
      ...machine.context(owner, journal.home), home: journal.home, note: message => notes.add(message),
      async canApply() {
        if (state.generation !== generation || !watching.has(key)) return false
        const fresh = await machine.read()
        const current = fresh.rows.find(r => r.owner.id === id)
        if (!current || fresh.home !== journal.home || JSON.stringify(current.owner) !== JSON.stringify(owner)) return false
        if (tree && !current.trees.some(t => t.id === tree!.id && JSON.stringify(tree) === JSON.stringify(t))) return false
        return !await refusal(current, fresh.rows) && state.generation === generation && watching.has(key)
      },
    }
    // A pending owner can need another pass even with no checkout to show.
    let retryOwner = false
    try {
      // Child checkouts can go on return, but the parent may still need its
      // temporary files. OMP workers share the root's PID and start identity.
      if (!row.alive && !row.tempsDone) {
        if (!await ctx.canApply()) return
        for (const item of await machine.temps(ctx, owner)) {
          if (item.status !== 'kept') continue
          retryOwner = true
          notes.add(`${item.name}: ${item.reason}`)
        }
        if (!retryOwner) await machine.mark(owner, 'temps')
      }
      for (tree of row.trees) {
        if (!await ctx.canApply()) {
          items.push({ machine: key, name: posix.basename(tree.path), reason: 'Session or checkout changed' })
          continue
        }
        const result = await machine.checkout(ctx, tree)
        if (result.status === 'kept') items.push({ machine: key, name: result.name, reason: result.reason })
        else await machine.mark(owner, result.status === 'gone' ? 'forget' : 'clear', tree)
      }
      tree = undefined
      if (!retryOwner && !items.length && !row.alive) await machine.mark(owner, 'done')
    } catch {
      retryOwner = true
      if (tree) items.push({ machine: key, name: posix.basename(tree.path), reason: 'Could not verify cleanup' })
      else notes.add('Could not verify session cleanup')
    }
    if (generation !== state.generation) return
    const rest = state.pending.filter(p => p !== pending)
    if (retryOwner || items.length) {
      retry.set(id, now() + 60_000)
      const next = { machine: key, owner: id, items, notes: [...notes] }
      if (JSON.stringify(next) === JSON.stringify(pending)) return
      rest.push(next)
    } else {
      retry.delete(id)
      if (notes.size) console.info('[pm] session cleanup:', [...notes].join('; '))
    }
    save({ generation, pending: rest })
  }
  return { toggle, view, observe, disconnected, generation: () => state.generation }
}
