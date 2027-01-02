// Which of the notifications a device still shows are over: read, or settled.
// What cannot be told for sure (an agent not listed, its machine offline, no status, projects off) stays.
import { createHash } from 'node:crypto'
import { lostToRestart, seenTurn, type CoreInventory, type CoreTerminal } from '../../shared/coreInventory'
import { taggedPane, taggedTask, type ShownAlert } from '../../shared/alertAbout'
import { stallStands } from '../../shared/pm/blocked'
import { needsHumanOver } from '../../shared/pm/needsHuman'
import type { Task } from '../../shared/pm/run'

export const decisionKey = (id: string) => createHash('sha256').update(id).digest('base64url').slice(0, 12)

export interface AlertsOverDeps {
  // The agent as herdr-core says it now, undefined when that is not sure.
  agent: (pane: string) => Pick<CoreTerminal, 'labels' | 'status' | 'state' | 'reason'> | undefined
  // When its conversation was last read, on any device (0: not since wherdr started).
  readAt: (pane: string) => number
  // Every terminal and the machines that answer, read now; null when herdr-core does not say.
  inventory: () => Promise<Pick<CoreInventory, 'terminals' | 'machines'> | null>
  // The ids of every decision still open, or null when that is not known.
  decisions: () => Promise<string[] | null>
  // A task as it is now; null: not found, or projects off.
  task: (id: string) => Promise<Task | null>
}

// Ended: gone from its machine's list while that machine answers, never only not seen.
const ended = (list: Awaited<ReturnType<AlertsOverDeps['inventory']>>, address: string) => {
  if (!list) return false
  const slash = address.indexOf('/')
  if (slash >= 0 && !list.machines.some(m => m.name === address.slice(0, slash) && m.state === 'connected')) return false
  const t = list.terminals.find(x => x.address === address)
  return !t || t.state === 'finished' || t.state === 'lost'
}

export async function alertsOver(alerts: ShownAlert[], deps: AlertsOverDeps): Promise<boolean[]> {
  const ids = alerts.some(a => 'decisions' in a.about) ? await deps.decisions() : null
  const open = ids && new Set(ids.map(decisionKey))
  let inventory: ReturnType<AlertsOverDeps['inventory']> | undefined
  return Promise.all(alerts.map(async ({ tag, about }) => {
    if ('decisions' in about) return open !== null && !about.decisions.some(k => open.has(k))
    if (about.kind === 'stall' || about.kind === 'needs-human' || about.kind === 'plan') {
      const task = await deps.task(taggedTask(about.kind, tag)!)
      if (!task) return false
      if (about.kind === 'stall') return !stallStands(task, about.at)
      // Another ask since has its own notification.
      if (about.kind === 'needs-human') return needsHumanOver(task) || task.needsHuman!.at > about.at
      // Its lines are never tried again: the user's until the feature is closed.
      const feature = task.feature ? await deps.task(task.feature) : null
      return task.archived !== undefined || !!feature && (!!feature.closed || feature.archived !== undefined)
    }
    const pane = taggedPane(tag)!
    if (deps.readAt(pane) >= about.at) return true
    const agent = deps.agent(pane)
    if (!agent) return about.terminal !== undefined && ended(await (inventory ??= deps.inventory()), about.terminal)
    if (about.terminal !== undefined && lostToRestart(agent)) return true
    // A later turn does not read this one: only `herdr.seen` does.
    if (about.kind === 'finished') return (seenTurn(agent) ?? -1) >= about.turn
    return about.kind === 'needs-you' && ['working', 'idle', 'done'].includes(agent.status?.state ?? '')
  }))
}
