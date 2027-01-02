// After herdr-core restarts (a reboot, an update), each coordinator it ended takes its last
// conversation up again, Alfred first: wherdr's setting `resumeCoordinators`, off by default.
// Only a terminal seen running since the setting was last turned on (`resumes` on its record, with that
// period's id) that herdr-core then says a restart ended counts, and once: one stopped on purpose, or
// ended before or while the setting was off, stays stopped, whatever a pass missed.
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
import { TRANSIENT, isGone, keepStopped, stillWoken } from './pmCoordinatorRest'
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

// Its sessions herdr-core lists; null: no answer.
async function sessions({ call, store }: Deps, key: string) {
  const labels = { 'wherdr.install': await store.install(), 'wherdr.coordinator': key }
  const r = await call<{ terminals: CoreTerminal[] }>('terminal.list', { labels }, 8000).catch(() => null)
  return r?.terminals.filter(t => Object.entries(labels).every(([k, v]) => t.labels?.[k] === v)) ?? null
}

// Its lock held. A resume whose answer was lost: its terminal becomes the record's once listed. Until
// then nothing else starts (refused, `busy`): it may run. Not listed LOST_MS later, its machine online: it never started.
const LOST_MS = 2 * 60_000
export async function adoptLost(deps: Deps, key: string) {
  const lost = (await deps.store.coordinator(key))?.lostStart
  if (!lost) return null
  const all = await sessions(deps, key), t = all?.find(x => x.labels?.['wherdr.start'] === lost.id)
  if (!t) {
    const machine = (await deps.store.project(key))?.machine ?? '', m = deps.machines().find(x => x.key === machine)
    if (!all || Date.now() - lost.at < LOST_MS || (machine && m?.status !== 'online')) throw new HerdrError('busy', UNSURE)
  }
  const cur = await deps.store.updateCoordinator(key, ({ lostStart, ...f }) => lostStart?.id !== lost.id ? null
    : { ...f, ...(t ? { terminal: t.address, ...(f.wokenBy && f.wokenBy.terminal === f.terminal ? { wokenBy: { ...f.wokenBy, terminal: t.address } } : {}) } : {}) })
  if (!t || !cur) return null
  await log(deps.store, key, 'resumed the last conversation after herdr-core restarted (confirmed late)')
  return cur
}
const UNSURE = 'herdr-core has not confirmed yet whether this coordinator resumed: try again in a moment'

// Coordinators being resumed here. A Resume asked meanwhile, or from a page that still shows the
// `stopped` terminal, gets the conversation already taken up again, not a second start.
const resuming = new Set<string>()
export const isResuming = (key: string) => resuming.has(key)
export async function alreadyResumed(deps: Deps, key: string, behind: boolean, stopped: unknown) {
  const adopted = await adoptLost(deps, key), terminal = (adopted ?? await deps.store.coordinator(key))?.terminal
  if (!terminal || !(adopted || behind || (typeof stopped === 'string' && stopped !== terminal))) return
  const t = await deps.call<CoreTerminal | null>('terminal.get', { terminal }, 3000).catch(e => (isGone(e) ? 'gone' as const : null))
  // No answer: it may run.
  if (!t) throw new HerdrError('unreachable', UNSURE)
  return t !== 'gone' && programRuns(t) ? terminal : undefined
}

// The id of the time the setting is on for (patchSettings: a new one each time it is turned on); undefined: off.
const period = async () => { const s = await readSettings(); return s.resumeCoordinators === '1' ? s.resumeCoordinatorsPeriod ?? '' : undefined }
const seen = (c: CoordinatorRecord, on: string) => !!c.terminal && c.resumes?.terminal === c.terminal && c.resumes.period === on

export async function resumeAfterRestart(deps: Deps, now = Date.now()): Promise<string[]> {
  const { store } = deps, on = await period()
  if (on === undefined) return []
  const [enabled, projects] = await Promise.all([store.enabled(), store.projects()])
  const mine = (await store.coordinators()).filter(c => !isStarting(c.project)
    && (c.project === MAIN || (enabled && projects.some(p => p.key === c.project) && coordinatorKey(c.project, projects) === c.project)))
  for (const c of mine) if (c.lostStart) await coordinatorLock(c.project, () => adoptLost(deps, c.project)).catch(() => {})
  const live = new Set(deps.panes().filter(p => !p.lostToRestart).map(p => p.coreAddress))
  const ended = (await Promise.all(mine.map(async (c) => {
    const terminal = c.terminal, runs = !!terminal && live.has(terminal)
    if (runs) keptSince.delete(terminal)
    if (!terminal || runs === seen(c, on)) return []
    const t = await deps.call<CoreTerminal | null>('terminal.get', { terminal }, 3000).catch(() => null)
    if (runs && programRuns(t)) await store.updateCoordinator(c.project, f => (f?.terminal === terminal ? { ...f, resumes: { terminal, period: on } } : null))
    return !runs && t?.reason && RESTART_REASONS.includes(t.reason) ? [{ c, terminal, kept: lostToRestart(t) }] : []
  }))).flat().sort((a, b) => Number(b.c.project === MAIN) - Number(a.c.project === MAIN))
  const resumed: string[] = [], busy = new Set<string>()
  for (const { c, terminal, kept } of ended) {
    const key = c.project
    if (!c.ran || !canResume(c.ran.program)) continue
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
    resuming.add(key)
    const r = await coordinatorLock(key, () => resume(deps, key, on)).finally(() => resuming.delete(key))
    if (r === 'resumed') resumed.push(key)
    // Only a launch takes the machine's turn.
    if (r !== 'skipped') { busy.add(machine); forgetMemory(machine) }
  }
  return resumed
}

// What herdr-core answers when it started nothing. Any other failure of a launch may hide one that runs.
const REFUSED = ['not_found', 'finished', 'spawn_failed', 'name_taken', 'blocked', 'busy', 'offline', 'machine_unknown', 'rpc']

// Its lock held.
async function resume(deps: Deps, key: string, on: string): Promise<'resumed' | 'failed' | 'skipped'> {
  const { store } = deps, others = await sessions(deps, key)
  if (!others || others.some(programRuns) || await period() !== on) return 'skipped'
  // Before the start: one that fails is the user's to try again, never looped. Null once the user, a wake or a message started it meanwhile.
  const cur = await store.updateCoordinator(key, (f) => { const { resumes: _, ...rest } = f; return seen(f, on) ? rest : null })
  if (!cur) return 'skipped'
  let launched = false, lostStart: string | undefined
  const call = (async (method: string, p: { labels?: Record<string, string> }, ms: number) => {
    if (method !== 'terminal.run') return deps.call(method, p, ms)
    launched = true
    return deps.call(method, p, ms).catch((e) => {
      if (!REFUSED.includes(e?.kind ?? e?.code)) lostStart = p.labels?.['wherdr.start']
      throw e
    })
  }) as Deps['call']
  // Started by a wake before the restart: it still stops again after it.
  const { terminal: _, userAt: _u, ...woken } = cur.wokenBy ?? { what: '', at: 0 }
  try {
    await startCoordinatorHeld({ ...deps, call }, key, { resume: true, only: true }, coordinatorUrls(new URL(`http://127.0.0.1:${serverPort()}`)), [], stillWoken(cur) ? woken : undefined)
    await log(store, key, 'resumed the last conversation after herdr-core restarted')
    return 'resumed'
  } catch (e) {
    await keepStopped(store, cur)
    // Maybe started: looked for at each pass (adoptLost), never started again here.
    if (lostStart) await store.updateCoordinator(key, f => ({ ...f, lostStart: { id: lostStart!, at: Date.now() } }))
    // Its machine cannot run it now: tried again at a later pass.
    else if (e instanceof HerdrError && TRANSIENT.includes(e.code)) { await store.updateCoordinator(key, f => ({ ...f, resumes: { terminal: cur.terminal!, period: on } })); return launched ? 'failed' : 'skipped' }
    await log(store, key, `${lostStart ? 'herdr-core did not confirm that it resumed' : 'could not resume'} the last conversation after herdr-core restarted: ${(e as Error).message}`)
    return launched ? 'failed' : 'skipped'
  }
}
