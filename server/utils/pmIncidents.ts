// Agents gone: the facts read on herdr-core (its machines, the terminals'
// exit, each core's start time) and the account's limit data, then the
// incidents shared/pm/incident.ts decides, recorded once per run.
import { BACK_MS, diagnose, isOpen, limitText, powerEvents, reachStep, slept, stillThere, type GoneAgent, type Reach, type Incident, type LimitAt, type MachineFacts, type TerminalFacts } from '../../shared/pm/incident'
import { accountQuota } from '../../shared/pm/pace'
import { LABEL, type Run } from '../../shared/pm/run'
import type { KeptTerminal } from '../../shared/pm/programResume'
import type { Quotas } from '../../shared/types'
import type { PmLaunchDeps } from './pmLaunch'
import { askRuns, presenceIn, type Presence } from './pmPresence'

export type CoreTerminal = KeptTerminal & TerminalFacts & { pid?: number }
export interface CoreList {
  terminals: CoreTerminal[]
  machines?: { name: string, state: string, since_ms?: number | null, why?: string | null }[]
  // The core that confirmed each absence, by machine key, for this pass only.
  coreStarts?: Map<string, number>
}
// quotas: the account readings (tests give their own); graceMs: the wait before each re-read.
export type IncidentDeps = PmLaunchDeps & { quotas?: () => Promise<Quotas>, graceMs?: number }

// herdr-core's reachability of each remote machine (by name), read each tick and
// with the app's state (reachStep). sleptAt: when a time away its power log showed sleep in ended (24 h).
const reach = new Map<string, Reach>()
const sleptAt = new Map<string, number>()
export const REACH = reach
const GAP_KEEP_MS = 3_600_000, SLEPT_KEEP_MS = 86_400_000, POWER_EVERY_MS = 60_000
export function noteReach(list: Pick<CoreList, 'machines'>, now: number) {
  for (const v of list.machines ?? []) {
    const r = reachStep(reach.get(v.name) ?? {}, v.state === 'connected', v.since_ms, now)
    if (r.gap && now - r.gap.to > GAP_KEEP_MS) delete r.gap
    if (r.gap && !reach.get(v.name)?.gap && slept(r.gap.power)) sleptAt.set(v.name, r.gap.to)
    reach.set(v.name, r)
  }
}
// Not back yet (away, or answering for less than BACK_MS): the machine reads as connecting, so nothing starts or resumes there.
export const notBack = (name: string) => reach.get(name)?.away != null
export const sleptRecently = (name: string, now = Date.now()) => {
  const at = sleptAt.get(name)
  return at && now - at < SLEPT_KEEP_MS ? at : undefined
}

const sh = (deps: Pick<IncidentDeps, 'call'>, on: string | undefined, script: string, args: string[], timeout: number) =>
  deps.call<{ code: number | null, stdout?: string }>('machine.exec', { argv: ['sh', '-c', script, 'sh', ...args], ...(on ? { on } : {}), timeout }, (timeout + 5) * 1000)
    .then(r => (r.code === 0 ? Buffer.from(r.stdout || '', 'base64').toString('utf8') : ''), () => '')
// The newest file of a conversation (Claude's or Codex's), its last write in seconds.
const WROTE_SCRIPT = 'f=$(ls -t "$HOME"/.claude/projects/*/"$1".jsonl "$HOME"/.codex/sessions/*/*/*/*"$1".jsonl 2>/dev/null | head -n 1); [ -n "$f" ] || exit 0; stat -c %Y "$f" 2>/dev/null || stat -f %m "$f"'
// macOS's power log (nothing elsewhere), its last sleep and wake lines.
const SLEEP_SCRIPT = 'command -v pmset >/dev/null 2>&1 || exit 0; pmset -g log 2>/dev/null | grep -E \'^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9:]{8} [+-][0-9]{4} (Sleep|Wake|DarkWake) \' | tail -n 300'
const onOf = (deps: IncidentDeps, key: string) => { const m = deps.machines().find(x => x.key === key); return m && !m.local ? m.label : undefined }
const GRACE_TRIES = 2, GRACE_MS = 3000

// A machine answering again but not back yet: its power log, read at once, each minute, and once its minute ran
// (only that read lets reachStep count it back: a DarkWake or Sleep after an older read holds it away).
export async function readPower(deps: IncidentDeps, now = Date.now()) {
  await Promise.all([...reach].filter(([, r]) => r.away != null && r.back != null && (r.powerAt == null || r.powerAt < r.back || now - r.powerAt > POWER_EVERY_MS || (now - r.back >= BACK_MS && r.powerAt < r.back + BACK_MS))).map(async ([name, r]) => {
    const power = powerEvents(await sh(deps, name, SLEEP_SCRIPT, [], 20), r.away!)
    const cur = reach.get(name)
    if (cur?.away === r.away) reach.set(name, { ...cur, power, powerAt: Date.now() })
  }))
}

export async function askRun(deps: Pick<PmLaunchDeps, 'call' | 'machines' | 'confirmMs'>, r: Pick<Run, 'id' | 'terminal' | 'machine'>): Promise<Presence> {
  return (await askRuns(deps, [r])).get(r.id)!
}

// Runs whose terminal herdr-core did not list, still there after all (WHR-863):
// just started, listed again after a short grace, or their conversation written
// in the last minute; or not known to be gone (askRun). They get no incident
// and keep their run this tick. One found finished joins the list, with its exit.
const noted = new Set<string>()
export async function heldRuns(deps: IncidentDeps, runs: Run[], list: CoreList): Promise<Set<string>> {
  const held = new Set<string>()
  const hold = (r: Run, facts: Partial<GoneAgent>) => {
    const why = stillThere({ run: r, ...facts }, Date.now())
    if (!why) return
    held.add(r.id)
    if (!noted.has(r.id)) { noted.add(r.id); void deps.store.task(r.task).then(t => t && deps.store.logTask(t, 'engine', `${r.role}: terminal not listed by herdr-core, ${why}: no incident`)).catch(() => {}) }
  }
  const away = (r: Run) => { const on = onOf(deps, r.machine); return on ? reach.get(on)?.away : undefined }
  const unlisted = runs.filter(r => {
    const p = presenceIn(list, r)
    if (p.is === 'there') hold(r, { seen: Date.now() })
    else if (!p.terminal) hold(r, { away: away(r) })
    return !p.terminal
  })
  const missing = () => unlisted.filter(r => !held.has(r.id))
  for (let i = 0; i < GRACE_TRIES && missing().length; i++) {
    const ms = deps.graceMs ?? GRACE_MS
    if (ms > 0) await new Promise(res => setTimeout(res, ms))
    const again = await deps.call<CoreList>('terminal.list', { all: true, labels: { [LABEL.install]: await deps.store.install() } }, 8000).catch(() => null)
    if (!again) continue
    noteReach(again, Date.now())
    for (const r of missing()) if (presenceIn(again, r).terminal) hold(r, { seen: Date.now() })
  }
  const ask = missing().filter(r => {
    const m = deps.machines().find(x => x.key === r.machine)
    if (!m) return false // a removed machine gets its own incident
    const link = !m.local && list.machines?.find(x => x.name === m.label)
    if (!link || link.state === 'connected') return true
    // A prolonged outage is an incident, not proof that an unconfirmed start failed.
    if (r.state === 'starting' || !r.terminal) hold(r, { unread: true })
    return false
  })
  const answers = await askRuns(deps, ask)
  for (const r of ask) {
    const { is, terminal, startedAt } = answers.get(r.id)!
    if (is === 'there') hold(r, { seen: Date.now() })
    else if (is === 'unread') hold(r, { unread: true, away: r.state === 'starting' || !r.terminal ? undefined : away(r) })
    else if (terminal) list.terminals.push(terminal)
    else if (startedAt !== undefined) (list.coreStarts ??= new Map()).set(r.machine, startedAt)
  }
  await Promise.all(missing().filter(r => r.session && !answers.get(r.id)?.terminal).map(async (r) => {
    const secs = Number((await sh(deps, onOf(deps, r.machine), WROTE_SCRIPT, [r.session!], 10)).trim())
    if (secs > 0) hold(r, { wrote: secs * 1000 })
  }))
  return held
}

export async function machineFacts(deps: IncidentDeps, list: CoreList, now: number): Promise<MachineFacts[]> {
  const machines = deps.machines()
  const local = machines.find(m => m.local)
  const status = local && !list.coreStarts?.has(local.key) ? await deps.call<{ uptime_ms?: number }>('server.status', {}, 8000).catch(() => null) : null
  // wherdr's agents still running on a machine: its terminals are `name/t7`, the local ones `t7`.
  const live = (local: boolean, name: string) => list.terminals.filter(t => t.state !== 'finished' && (local ? !t.address.includes('/') : t.address.startsWith(`${name}/`))).length
  return machines.map((m): MachineFacts => {
    const coreStartedAt = list.coreStarts?.get(m.key) ?? (m.local && typeof status?.uptime_ms === 'number' ? now - status.uptime_ms : undefined)
    if (m.local) return { key: m.key, label: m.label, state: 'connected', live: live(true, ''), coreStartedAt }
    const v = list.machines?.find(x => x.name === m.label)
    if (!v) return { key: m.key, label: m.label, state: m.status === 'online' ? 'connected' : m.status, why: m.error, coreStartedAt }
    const r = reach.get(m.label)
    // wherdr's own check already failed (ssh): offline now, even while herdr-core's list still says connected.
    if (m.status === 'offline' && v.state === 'connected') return { key: m.key, label: m.label, state: 'offline', why: m.error, live: live(false, m.label) }
    return { key: m.key, label: m.label, state: v.state, since: v.since_ms, why: v.why, live: live(false, m.label), ...(r ? { reach: r } : {}), coreStartedAt }
  })
}

export const readAccounts = (deps: IncidentDeps) => (deps.quotas ?? (async () => (await import('./quotas')).readQuotas()))().catch(() => null)
export const limitOf = (q: Quotas | null): LimitAt => (program, machine, at) => {
  if (!q) return null
  const account = q.accounts?.find(a => a.program === program && a.machines.includes(machine))
  const quota = account ? accountQuota(q, account) : program === 'claude' || program === 'codex' ? q[program] : null
  return limitText(quota, at)
}

// The incidents of these runs, whose agents are not running (none already recorded).
export async function recordGone(deps: IncidentDeps, runs: Run[], list: CoreList, now = Date.now()): Promise<Map<string, Incident>> {
  const byRun = new Map<string, Incident>()
  // Incidents are stored oldest first. Only the latest interruption of a run can still be open.
  for (const i of await deps.store.incidents()) for (const id of i.runs) {
    if (i.back?.includes(id)) byRun.delete(id)
    else byRun.set(id, i)
  }
  // A kept worker can be interrupted again under the same run id.
  for (const r of runs) if (r.recoveredIncident && r.recoveredIncident === byRun.get(r.id)?.id) byRun.delete(r.id)
  const fresh = runs.filter(r => !byRun.has(r.id))
  if (!fresh.length) return byRun
  const gone: GoneAgent[] = await Promise.all(fresh.map(async (run) => {
    const t = list.terminals.find(x => x.labels?.[LABEL.run] === run.id)
    if (!t || t.state !== 'finished') return { run }
    // An agent that ended on its own: the last lines it printed say why, when they do.
    const out = await deps.call<{ text?: string }>('terminal.read', { terminal: t.address, lines: 20 }, 3000).catch(() => null)
    return { run, terminal: { ...t, lastLines: String(out?.text ?? '') } }
  }))
  const ended = gone.some(g => g.terminal)
  const quotas = ended ? await readAccounts(deps) : null
  const found = diagnose(gone, await machineFacts(deps, list, now), limitOf(quotas), now)
  // A machine out of reach again while its incident is open: it joins that one (one incident, one wake per time away).
  const away = (i: Pick<Incident, 'cause'>) => i.cause === 'offline' || i.cause === 'unreachable'
  const tasks = await deps.store.tasks()
  const open = (await deps.store.incidents()).filter(i => away(i) && isOpen(i, tasks))
  const alone: typeof found = []
  for (const i of found) {
    const to = away(i) ? open.find(o => o.machine === i.machine && !i.runs.some(id => o.runs.includes(id))) : undefined
    if (!to) { alone.push(i); continue }
    for (const id of i.runs) { await deps.store.linkIncident(to.id, gone.find(g => g.run.id === id)!.run.task, id); byRun.set(id, to) }
  }
  const added = await deps.store.addIncidents(alone)
  for (const i of added) for (const id of i.runs) byRun.set(id, i)
  for (const i of added) for (const id of i.tasks) {
    const task = await deps.store.task(id)
    const facts = i.evidence.filter(e => e.startsWith(`${id} `))
    if (task) await deps.store.logTask(task, 'engine', `incident ${i.id} on ${i.label}: ${i.cause} (${(facts.length ? facts : i.evidence).join('; ')})`)
  }
  return byRun
}
