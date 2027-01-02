// Home's All tab, with semantic waits even when a device hides Waiting.
// Only return fixed reasons and displayed dependency IDs, never pane text.
import { MAIN } from '../../shared/pm/coordinator'
import type { Task } from '../../shared/pm/run'
import type { MachineInfo, Pane } from '../../shared/types'
import { individualAgentRows } from '../../app/utils/homeAgentRows'
import { HOME_GROUP_TITLE, coordinatorGroup, coordinatorPaneOf, homeEntries, homePane, offlineLabel, stateMachines, waitReason } from '../../app/utils/homeGrouping'
import { t } from '../../app/utils/i18n'
import type { CountGroup } from '../../app/utils/projectTabs'
import type { CoreAdminDeps } from './coreCreate'
import { boardAgents } from './pmBoard'
import type { PmStore } from './pmStore'

export interface HomeStatus {
  group: typeof HOME_GROUP_TITLE[CountGroup] | null
  reason: string
  since: number | null // epoch ms, null when the start is unknown
}
export type HomeStatusDeps = Pick<CoreAdminDeps, 'machines' | 'panes' | 'workspaces' | 'tabs'> & { store: PmStore }

const noCard = (reason: string): HomeStatus => ({ group: null, reason, since: null })

function paneReason(pane: Pane, group: CountGroup) {
  if (group === 'blocked') {
    if (pane.wait === 'permission') return t('Permission needed')
    if (pane.wait === 'auth' || pane.screen?.kind === 'login') return t('Sign-in needed')
    if (pane.wait === 'question' || pane.prompt || pane.pendingPrompt) return t('Question pending')
    return t('User action needed')
  }
  if (group === 'working') return t('Agent active')
  if (pane.usageLimit) return t('Provider quota reached')
  return pane.status === 'done' ? t('Turn finished') : pane.status === 'idle' ? t('Agent idle') : t('No reported status')
}

export async function taskHomeStatus(deps: HomeStatusDeps, task: Task): Promise<HomeStatus> {
  const agents = await boardAgents(deps.store)
  const coordinators = new Set((await deps.store.coordinators()).flatMap(c => c.terminal ? [c.terminal] : []))
  const machines = deps.machines()
  const shown = stateMachines<MachineInfo>(machines.length ? machines : [{ key: '', label: '', local: true, status: 'online', error: null }], null)
  const state = { panes: deps.panes().map(homePane), workspaces: deps.workspaces(), tabs: deps.tabs?.() }
  const entries = homeEntries(state, shown, agents,
    rows => individualAgentRows(rows, coordinators), true)
  const lead = entries.find(e => e.lead.task === task.id)?.lead
  if (!lead) return noCard(t('No card on Home'))
  const { group, since, wait } = lead.status
  return {
    group: HOME_GROUP_TITLE[group],
    reason: wait ? waitReason(wait) : offlineLabel(lead.machine) || paneReason(lead.row.lead, group),
    since: since ?? null,
  }
}

export async function coordinatorHomeStatus(deps: HomeStatusDeps, scope: string): Promise<HomeStatus> {
  const c = await deps.store.coordinator(scope)
  const terminal = coordinatorPaneOf(deps.panes(), c?.terminal)
  if (!terminal) return noCard(c?.terminal && c.ran ? t('Stopped') : t('Not started'))
  const pane = homePane(terminal)
  const off = offlineLabel(deps.machines().find(m => m.key === (pane.machine || '')))
  if (off) return noCard(off)
  const proposal = scope !== MAIN && c?.proposal
  const undelivered = c?.undelivered && !c.undelivered.queued
  const group = coordinatorGroup(pane, !!proposal)
  return {
    group: HOME_GROUP_TITLE[group],
    reason: undelivered ? t('First message not delivered') : proposal ? t('A workflow change waits for you') : paneReason(pane, group),
    since: (proposal ? proposal.at : pane.since) ?? null,
  }
}
