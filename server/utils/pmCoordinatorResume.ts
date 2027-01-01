// After herdr-core restarts (a reboot, an update), each coordinator it ended takes its last
// conversation up again, Alfred first: wherdr's setting `resumeCoordinators`, off by default. Only
// what herdr-core says ended in a restart counts, so one the user or wherdr stopped stays stopped.
// Once per ended terminal (`restarted` on its record). While the setting is off an ended one is
// marked too: turning it on acts on the next restart, never on all those stopped before.
// One start per machine and pass, and none while the machine is under the memory it keeps free
// (Settings › Machines): each reading counts the agent started before.
import { MAIN, canResume } from '../../shared/pm/coordinator'
import { RESTART_REASONS, lostToRestart, programRuns, type CoreTerminal } from '../../shared/coreInventory'
import { DEFAULT_MEMORY, gb, memoryStrain, reserveOf, roomWord } from '../../shared/pm/memory'
import { KEPT_WAIT_MS } from '../../shared/pm/programResume'
import { coordinatorKey } from '../../shared/pm/workspace'
import type { CoreAdminDeps } from './coreCreate'
import type { CoordinatorRecord, PmStore } from './pmStore'
import { coordinatorLock, coordinatorUrls, isStarting, serverPort, startCoordinatorHeld } from './pmCoordinator'
import { TRANSIENT, keepStopped, stillWoken } from './pmCoordinatorRest'
import { forgetMemory, machineCapacity, readMemorySettings } from './pmMemory'
import { HerdrError } from './herdr'
import { readSettings } from './settings'

type Deps = CoreAdminDeps & { store: PmStore, alfredHome?: string, startGapMs?: number }

// Terminal → since when it is seen as a kept shell, which herdr-core may still start again itself.
const keptSince = new Map<string, number>()
// Terminals whose wait for memory the log already said.
const waitSaid = new Set<string>()

// Alfred has no project log: the server's.
const log = async (store: PmStore, key: string, text: string) => {
  if (key === MAIN) console.info(`[pm] Alfred: ${text}`)
  else await store.logProject(key, { by: 'engine', text }).catch(() => {})
}

// Why the machine has no room for one more agent; undefined: it has, or its memory cannot be read.
async function noRoom(deps: Deps, machine: string) {
  const [mem, all] = await Promise.all([machineCapacity(deps, machine), readMemorySettings()])
  const reserve = reserveOf(all[machine] ?? DEFAULT_MEMORY, mem)
  if (!mem) return
  return mem.available < reserve ? `${gb(mem.available)} ${roomWord(mem)}, under ${gb(reserve)}` : memoryStrain(mem, false)
}

// Is one of its sessions running, in another terminal than its record's (a start whose answer was lost)? No answer: taken as yes.
async function runsElsewhere({ call, store }: Deps, key: string) {
  const labels = { 'wherdr.install': await store.install(), 'wherdr.coordinator': key }
  const r = await call<{ terminals: CoreTerminal[] }>('terminal.list', { labels }, 8000).catch(() => null)
  return !r || r.terminals.some(t => programRuns(t) && Object.entries(labels).every(([k, v]) => t.labels?.[k] === v))
}

export async function resumeAfterRestart(deps: Deps, now = Date.now()): Promise<string[]> {
  const { store } = deps, on = (await readSettings()).resumeCoordinators === '1'
  const [enabled, projects, all] = await Promise.all([store.enabled(), store.projects(), store.coordinators()])
  const live = new Set(deps.panes().filter(p => !p.lostToRestart).map(p => p.coreAddress))
  const stopped = all.filter(c => c.terminal && c.restarted !== c.terminal && !live.has(c.terminal) && !isStarting(c.project)
    && (c.project === MAIN || (enabled && projects.some(p => p.key === c.project) && coordinatorKey(c.project, projects) === c.project)))
  const ended = (await Promise.all(stopped.map(async (c) => {
    const t = await deps.call<CoreTerminal | null>('terminal.get', { terminal: c.terminal }, 3000).catch(() => null)
    return t?.reason && RESTART_REASONS.includes(t.reason) ? [{ c, kept: lostToRestart(t) }] : []
  }))).flat().sort((a, b) => Number(b.c.project === MAIN) - Number(a.c.project === MAIN))
  const resumed: string[] = [], busy = new Set<string>()
  for (const { c, kept } of ended) {
    const key = c.project, terminal = c.terminal!
    const mark = () => store.updateCoordinator(key, f => (f?.terminal === terminal && f.restarted !== terminal ? { ...f, restarted: terminal } : null))
    if (!on || !c.ran || !canResume(c.ran.program)) { await mark(); continue }
    if (kept) {
      if (!keptSince.has(terminal)) keptSince.set(terminal, now)
      if (now - keptSince.get(terminal)! < KEPT_WAIT_MS) continue
    }
    const machine = projects.find(p => p.key === key)?.machine ?? ''
    if (busy.has(machine)) continue
    const short = await noRoom(deps, machine)
    if (short) {
      if (!waitSaid.has(terminal)) await log(store, key, `its conversation resumes after the restart once its machine has room: ${short}`)
      waitSaid.add(terminal)
      continue
    }
    busy.add(machine)
    if (await coordinatorLock(key, () => resume(deps, key, mark))) resumed.push(key)
    forgetMemory(machine)
  }
  return resumed
}

// Its lock held. mark: null once the user, a wake or a message started it meanwhile.
async function resume(deps: Deps, key: string, mark: () => Promise<CoordinatorRecord | null>) {
  const { store } = deps
  if (await runsElsewhere(deps, key)) return false
  // Before the start: one that fails is the user's to try again, never looped.
  const cur = await mark()
  if (!cur) return false
  // Started by a wake before the restart: it still stops again after it.
  const { terminal: _, userAt: _u, ...woken } = cur.wokenBy ?? { what: '', at: 0 }
  try {
    await startCoordinatorHeld(deps, key, { resume: true }, coordinatorUrls(new URL(`http://127.0.0.1:${serverPort()}`)), [], stillWoken(cur) ? woken : undefined)
    await log(store, key, 'resumed the last conversation after herdr-core restarted')
    return true
  } catch (e) {
    await keepStopped(store, cur)
    // Its machine cannot run it now: tried again at a later pass.
    if (e instanceof HerdrError && TRANSIENT.includes(e.code)) await store.updateCoordinator(key, ({ restarted: _r, ...f }) => f)
    else await log(store, key, `could not resume the last conversation after herdr-core restarted: ${(e as Error).message}`)
    return false
  }
}
