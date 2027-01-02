// Running subagents are read off the poll's critical path, one probe per machine.
// Anything not proven current for the program now in the terminal is dropped.
import type { CoreTerminal } from '../../shared/coreInventory'
import type { HerdrState } from '../../shared/types'
import { codexStableName } from './codexDaemon'
import { inBackgroundSlot } from './coreSlots'
import { machineOfAddress } from './coreTranscripts'
import { readSubagents } from './subagentProbe'

// Under the 5 s idle poll, so that each one may start a probe.
const INTERVAL = 4500
const LATE = 10_000
const STALE = 15_000
const PROGRAMS = new Set(['omp', 'claude', 'codex', 'agy'])

type Input = Parameters<typeof readSubagents>[1][number]
type Result = Awaited<ReturnType<typeof readSubagents>>[number]
// One program in one terminal, under one title: replaced when any of it changes,
// so a probe still in flight for the previous one lands nowhere.
interface Session { key: string, input: Input, at: number, result?: Result }
const shown = ({ result }: Session) => result === null ? null : result?.agents

export function createCoreSubagents(deps: {
  terminal: (address: string) => CoreTerminal | undefined
  call: Parameters<typeof readSubagents>[2]
  wake: () => void
  read?: typeof readSubagents
  now?: () => number
}) {
  const now = deps.now ?? Date.now
  const read = deps.read ?? readSubagents
  let sessions = new Map<string, Session>()
  const lanes = new Map<string, { at: number, busy: boolean }>()
  // Machines that had sessions: one more probe after the last one goes removes its reporter's files.
  const unswept = new Set<string>()

  async function probe(on: string, batch: Session[]) {
    const lane = lanes.get(on)
    const started = now()
    let results: Result[] = []
    try {
      const inputs = batch.map(({ input, result }) => result?.seen ? { ...input, seen: result.seen } : input)
      // Disabling collection invalidates both queued reads and in-flight replies.
      results = await inBackgroundSlot(on, INTERVAL, () => lanes.get(on) === lane ? read(on, inputs, deps.call) : Promise.resolve([]))
      if (!batch.length && lanes.get(on) === lane) unswept.delete(on)
      if (now() - started > LATE) results = []
    } catch { /* unavailable: cleared below */ }
    if (lanes.get(on) !== lane) return
    // Two terminals naming one conversation: neither can be told apart.
    const roots = results.map((r, i) => r?.root ? JSON.stringify([batch[i]!.input.program, r.root]) : null)
    let changed = false
    batch.forEach((s, i) => {
      const before = JSON.stringify(shown(s))
      const root = roots[i]
      s.result = root && roots.indexOf(root) !== roots.lastIndexOf(root) ? null : results[i]
      s.at = now()
      changed ||= JSON.stringify(shown(s)) !== before
    })
    if (changed) deps.wake()
  }

  return {
    apply(state: HerdrState, enabled: boolean) {
      if (!enabled) {
        sessions.clear()
        lanes.clear()
        unswept.clear()
        for (const p of state.panes) delete p.subagents
        return
      }
      const online = new Set(state.ok === false ? [] : state.machines?.filter(m => m.status === 'online').map(m => m.local ? '' : m.label))
      const next = new Map<string, Session>()
      const batches = new Map<string, Session[]>()
      for (const p of state.panes) {
        delete p.subagents
        if (!p.coreAddress || !p.agent || !PROGRAMS.has(p.agent) || p.lostToRestart || p.stopped) continue
        const on = machineOfAddress(p.coreAddress)
        const pid = deps.terminal(p.coreAddress)?.pid
        if (!pid || !online.has(on)) continue
        const input = { pid, program: p.agent, cwd: p.cwd, title: p.agent === 'codex' ? codexStableName(p) : null, root: p.agentSession }
        const key = JSON.stringify([p.coreAddress, p.bornAt, input])
        const old = sessions.get(p.id)
        const session = old?.key === key ? old : { key, input, at: 0 }
        next.set(p.id, session)
        const batch = batches.get(on)
        if (batch) batch.push(session)
        else batches.set(on, [session])
        unswept.add(on)
        const agents = now() - session.at < STALE ? shown(session) : undefined
        if (agents !== undefined) p.subagents = agents
      }
      sessions = next
      for (const on of unswept) if (online.has(on) && !batches.has(on)) batches.set(on, [])
      for (const [on, batch] of batches) {
        const lane = lanes.get(on) ?? { at: -Infinity, busy: false }
        if (lane.busy || now() - lane.at < INTERVAL) continue
        lanes.set(on, lane)
        lane.busy = true
        lane.at = now()
        void probe(on, batch).finally(() => { lane.busy = false })
      }
    },
  }
}
