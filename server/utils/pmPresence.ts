// Is an agent there? herdr-core gives a machine that does not answer its list
// within 3 s as `connected` with no terminal and no error (measured on 0.1.21),
// which a busy link does right after wherdr restarts: such a list shows that
// agents are there, never that they are gone. Gone takes the machine's own
// herdr-core: settled since its start, and saying it on two reads in a row.
import { setTimeout as sleep } from 'node:timers/promises'
import type { CoreList, CoreTerminal } from './pmIncidents'
import type { PmLaunchDeps } from './pmLaunch'
import { LABEL, type Run } from '../../shared/pm/run'
import { lostToRestart } from '../../shared/coreInventory'
import { keptHolds } from '../../shared/pm/programResume'

type Deps = Pick<PmLaunchDeps, 'call' | 'machines' | 'confirmMs'>
export interface OwnCore { startedAt?: number, terminals: CoreTerminal[] }

const CONFIRM_MS = 4000
// A core this young may still be taking its terminals back.
const SETTLE_MS = 30_000

const OWN_SCRIPT = 'p=$(command -v herdr-core) || p=$HOME/.local/bin/herdr-core; q=$1; shift; printf "%s\\n" "$q" | "$p" connect "$@"'

// What a machine's own herdr-core says; undefined: no answer. A remote one is asked
// there, and must be that machine's (its permanent id): `connect` may start another.
export async function ownCore(deps: Deps, machine: string, params: object = { all: true }): Promise<OwnCore | undefined> {
  const m = deps.machines().find(x => x.key === machine)
  if (!m || (!m.local && m.status === 'offline')) return
  const read = (status: { uptime_ms?: number } | null | undefined, list: CoreList | undefined, prefix = ''): OwnCore | undefined => {
    if (!Array.isArray(list?.terminals)) return
    // Exclude terminals of other machines this core reaches itself.
    const terminals = list.machines?.length ? list.terminals.filter(t => !list.machines!.some(x => t.address.startsWith(`${x.name}/`))) : list.terminals
    return {
      ...(typeof status?.uptime_ms === 'number' ? { startedAt: Date.now() - status.uptime_ms } : {}),
      terminals: prefix ? terminals.map(t => ({ ...t, address: `${prefix}/${t.address}` })) : terminals,
    }
  }
  try {
    if (m.local) {
      const [status, list] = await Promise.all([deps.call<{ uptime_ms?: number }>('server.status', {}, 8000).catch(() => null), deps.call<CoreList>('terminal.list', params, 8000)])
      return read(status, list)
    }
    const known = (await deps.call<{ machines?: { name: string, id?: string, session?: string | null }[] }>('machine.list', {}, 8000)).machines?.find(x => x.name === m.label)
    if (!known?.id) return
    const ask = [{ method: 'hello', params: { generation: 1, framed: false } }, { method: 'server.status', params: {} }, { method: 'terminal.list', params }]
      .map((x, i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1, ...x })).join('\n')
    const r = await deps.call<{ code: number | null, stdout?: string }>('machine.exec', { argv: ['sh', '-c', OWN_SCRIPT, 'sh', ask, ...(known.session ? ['--session', known.session] : [])], on: m.label, timeout: 15 }, 20_000)
    if (r.code !== 0) return
    const answers = Buffer.from(r.stdout || '', 'base64').toString('utf8').trim().split('\n').map(l => JSON.parse(l) as { id?: number, result?: unknown })
    const of = <T>(id: number) => answers.find(a => a.id === id)?.result as T | undefined
    if (of<{ core?: { id?: string } }>(1)?.core?.id !== known.id) return
    return read(of(2), of(3), m.label)
  } catch { /* no answer */ }
}

// One read per machine for a whole pass.
export function coreReader(deps: Deps, params?: object) {
  const seen = new Map<string, Promise<OwnCore | undefined>>()
  return (machine: string) => {
    if (!seen.has(machine)) seen.set(machine, ownCore(deps, machine, params))
    return seen.get(machine)!
  }
}

// Without its start time, nothing says it is.
export const settled = (own: OwnCore) => own.startedAt !== undefined && Date.now() - own.startedAt >= SETTLE_MS

// A machine's own list, good to say that something is not there: read a second time unless the
// first shows it (shows), its herdr-core settled both times. undefined: not known.
export async function provenCore(deps: Deps, machine: string, params: object, shows: (own: OwnCore) => boolean): Promise<OwnCore | undefined> {
  const first = await ownCore(deps, machine, params)
  if (!first || shows(first)) return first
  if (!settled(first)) return
  const ms = deps.confirmMs ?? CONFIRM_MS
  if (ms > 0) await sleep(ms)
  const again = await ownCore(deps, machine, params)
  return again && (shows(again) || settled(again)) ? again : undefined
}

// gone with its terminal: it ended, for certain. unread: nothing is known.
export interface Presence { is: 'there' | 'gone' | 'unread', terminal?: CoreTerminal, startedAt?: number }
export function presenceIn(own: OwnCore | undefined, r: Pick<Run, 'id' | 'terminal'>): Presence {
  if (!own) return { is: 'unread' }
  // By its label, or its address unless that was given again to another run.
  let terminal: CoreTerminal | undefined
  for (const t of own.terminals) {
    const run = t.labels?.[LABEL.run]
    if (run ? run !== r.id : !r.terminal || t.address !== r.terminal) continue
    terminal = t
    if (t.state !== 'finished') break
  }
  const at = own.startedAt === undefined ? {} : { startedAt: own.startedAt }
  if (terminal) return { is: terminal.state === 'finished' ? 'gone' : 'there', terminal, ...at }
  return { is: settled(own) ? 'gone' : 'unread', ...at }
}

// It is there, and nothing shows that a plain shell replaced its agent (a restart's, or the one left on its exit).
export const agentIn = (p: Presence, r: Pick<Run, 'program'>) =>
  p.is === 'there' && !lostToRestart(p.terminal) && keptHolds(r, p.terminal!) !== 'shell'

// Each run as its machine's own herdr-core says; one it does not know is asked for again a little later.
export async function askRuns(deps: Deps, runs: Pick<Run, 'id' | 'terminal' | 'machine'>[]): Promise<Map<string, Presence>> {
  const out = new Map<string, Presence>()
  const ask = async (some: typeof runs) => {
    const own = coreReader(deps)
    await Promise.all(some.map(async r => out.set(r.id, presenceIn(await own(r.machine), r))))
  }
  await ask(runs)
  const missing = runs.filter(r => { const p = out.get(r.id)!; return p.is === 'gone' && !p.terminal })
  if (missing.length) {
    const ms = deps.confirmMs ?? CONFIRM_MS
    if (ms > 0) await sleep(ms)
    await ask(missing)
  }
  return out
}
