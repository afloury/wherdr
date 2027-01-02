// Pure projection shared by the Home list and pm show --status.
import type { AgentWait } from '../../shared/pm/run'
import { labelKey, type TaskAgent } from '../../shared/pm/taskAgents'
import { paneGroup, spaceRows, urgency, type Row } from '../../shared/spaces'
import type { MachineInfo, Pane } from '../../shared/types'
import { isIndividualAgentRow } from './homeAgentRows'
import { t, tl } from './i18n'
import type { CountGroup } from './projectTabs'
import { groupTaskAgents } from './taskAgentRow'
import { knownScreen } from './waitScreen'

export const HOME_GROUP_TITLE = { blocked: 'Your turn', working: 'Working', waiting: 'Waiting', ready: 'Ready' } as const satisfies Record<CountGroup, string>

export const homePane = (p: Pane): Pane =>
  (p.prompt?.options || knownScreen(p)) && p.status !== 'working' ? { ...p, status: 'blocked' } : p

export const offlineLabel = (m?: MachineInfo) =>
  !m || m.status === 'online' ? '' : `${m.status === 'connecting' ? t('Reconnecting…') : t('Offline')} · ${m.label || t('This machine')}`

export const coordinatorPaneOf = (panes: readonly Pane[] | undefined, terminal?: string) =>
  terminal ? panes?.find(p => p.coreAddress === terminal && !p.lostToRestart) : undefined

export function coordinatorGroup(p: Pane, proposal = false): CountGroup {
  if (proposal) return 'blocked'
  const group = paneGroup(p)
  return group === 'unknown' ? 'ready' : group
}

export const homeTaskAgent = (p: Pane | null | undefined, agents: Record<string, TaskAgent>) =>
  (p?.coreAddress ? agents[p.coreAddress] : undefined) ?? (p?.task && p.role ? agents[labelKey(p.task, p.role)] : undefined)

export function waitReason(wait: AgentWait) {
  if (wait.kind === 'dependency') return tl(`Waiting for ${wait.detail}`)
  return wait.kind === 'ci' ? t('CI checks pending') : t('Review pending')
}

// A task intervention can start without any change to the underlying terminal.
export function homePaneState(p: Pane, agent?: TaskAgent): { group: CountGroup, since?: number, wait?: AgentWait } {
  const group = paneGroup(p)
  if (group === 'working' || group === 'blocked') return { group, since: p.since }
  if (agent?.intervention) return { group: 'blocked', since: agent.interventionSince }
  if (group === 'ready' && agent?.waiting)
    return { group: 'waiting', since: agent.waiting.since, wait: agent.waiting }
  return { group: 'ready', since: p.since }
}

// Waiting comes between Working and Ready; otherwise retain core's unread-first order.
export const rowUrgency = (r: Row, group: CountGroup) =>
  group === 'blocked' ? 0 : group === 'waiting' ? 1.5 : urgency(r.lead)

export function homeEntries(
  state: Parameters<typeof spaceRows>[0],
  machines: { online: readonly MachineInfo[], away: readonly MachineInfo[] },
  agents: Record<string, TaskAgent>,
  rowsOf: (rows: Row[]) => Row[],
  showWaiting: boolean,
) {
  const cards = []
  for (const machine of [...machines.online, ...machines.away]) {
    const online = machine.status === 'online'
    for (const row of rowsOf(spaceRows(state, machine.key))) {
      const agent = isIndividualAgentRow(row) ? homeTaskAgent(row.lead, agents) : undefined
      if (!online && !agent) continue
      const status = homePaneState(row.lead, showWaiting && online ? agent : undefined)
      cards.push({ row, machine, task: agent?.task, status })
    }
  }
  return groupTaskAgents(cards, c => c.task, c => rowUrgency(c.row, c.status.group))
}

interface MachineLike { key: string, baseKey?: string, status: 'online' | 'connecting' | 'offline' }

// Machines of State mode, filtered by the machine bar (its keys are base keys,
// so a named session follows its machine) and in the bar's selected order.
// Online machines feed the merged groups and the machine row at the top;
// offline or reconnecting ones only get the compact line at the bottom.
export function stateMachines<M extends MachineLike>(list: readonly M[], selected: readonly string[] | null) {
  const base = (m: M) => m.baseKey ?? m.key
  const shown = list.filter(m => selected === null || selected.includes(base(m)))
  if (selected) shown.sort((a, b) => selected.indexOf(base(a)) - selected.indexOf(base(b)))
  return { online: shown.filter(m => m.status === 'online'), away: shown.filter(m => m.status !== 'online') }
}

export type HomeGroupBy = 'status' | 'project'

// The rows of each project, in the given order; projects it does not list follow, rows of none come last.
export function byProject<R>(rows: readonly R[], projectOf: (r: R) => string | undefined, order: readonly string[]): { project: string | undefined, rows: R[] }[] {
  const groups = new Map<string | undefined, R[]>()
  for (const r of rows) {
    const p = projectOf(r), list = groups.get(p)
    if (list) list.push(r); else groups.set(p, [r])
  }
  const at = (p: string | undefined) => { const i = p === undefined ? Infinity : order.indexOf(p); return i < 0 ? order.length : i }
  return [...groups].map(([project, rows]) => ({ project, rows })).sort((a, b) => (at(a.project) === at(b.project) ? 0 : at(a.project) - at(b.project)))
}
