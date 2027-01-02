// Which of the notifications a device still shows are over: read, or settled.
// What cannot be told for sure (an agent not listed, its machine offline, no status, projects off) stays.
import { createHash } from 'node:crypto'
import type { Choices } from '../../shared/types'
import { lostToRestart, seenTurn, TEST_LABEL, type CoreTerminal } from '../../shared/coreInventory'
import { taggedPane, taggedTask, type ShownAlert, type TaskUpdate } from '../../shared/alertAbout'
import { stallStands } from '../../shared/pm/blocked'
import { needsHumanOver } from '../../shared/pm/needsHuman'
import type { Task } from '../../shared/pm/run'
import { taskFinishOver } from './pmFinish'

export const decisionKey = (id: string) => createHash('sha256').update(id).digest('base64url').slice(0, 12)
// A question on an agent's screen, its words left out. call: named by its tool call or request, not
// by how the screen shows it (choices.ts looseIdentity).
export const promptAsks = (p: Pick<Choices, 'identity' | 'question'>) =>
  ({ asks: decisionKey(p.identity || p.question || ''), ...(p.identity && !p.identity.startsWith('screen:') ? { call: true as const } : {}) })

// The task updates read in a task's sheet, on any device (useTaskRead.ts). In memory: a restart forgets them.
const readUpdates = new Set<string>()
const updateKey = (task: string, u: TaskUpdate) => JSON.stringify([u.kind, task, u.of])
export function noteTaskRead(task: string, u: TaskUpdate) {
  if (readUpdates.size > 2000) readUpdates.clear()
  readUpdates.add(updateKey(task, u))
}
export const taskRead = (task: string, u: TaskUpdate) => readUpdates.has(updateKey(task, u))

export interface AlertsOverDeps {
  // The agent as herdr-core says it now, undefined when that is not sure.
  agent: (pane: string) => Pick<CoreTerminal, 'labels' | 'status' | 'state' | 'reason' | 'turn' | 'created_ms'> | undefined
  // What its screen last said: the question on it (promptAsks), or its empty input field. Neither when it could not be read.
  screen: (pane: string) => { asks?: string, call?: boolean, input?: boolean }
  // It asked something else since.
  askedSince: (pane: string, at: number) => boolean
  // When its conversation was last read, on any device (0: not since wherdr started).
  readAt: (pane: string) => number
  // herdr-core says this terminal has ended: its own answer, never that it is not listed.
  gone: (address: string) => Promise<boolean>
  // The ids of every decision still open, or null when that is not known.
  decisions: () => Promise<string[] | null>
  // A task as it is now; null: not found, or projects off.
  task: (id: string) => Promise<Task | null>
  // This very update was on screen in the task's sheet, on any device.
  taskRead: (id: string, update: TaskUpdate) => boolean
}

export async function alertsOver(alerts: ShownAlert[], deps: AlertsOverDeps): Promise<boolean[]> {
  const ids = alerts.some(a => 'decisions' in a.about) ? await deps.decisions() : null
  const open = ids && new Set(ids.map(decisionKey))
  return Promise.all(alerts.map(async ({ tag, about }) => {
    if ('decisions' in about) return open !== null && !about.decisions.some(k => open.has(k))
    if (about.kind === 'stall' || about.kind === 'needs-human' || about.kind === 'plan') {
      const id = taggedTask(about.kind, tag)!
      if (deps.taskRead(id, about)) return true
      const task = await deps.task(id)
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
    if (about.kind === 'finished' && about.task !== undefined) {
      const task = await deps.task(about.task)
      if (task && taskFinishOver(task)) return true
    }
    const agent = deps.agent(pane)
    if (!agent) return about.terminal !== undefined && deps.gone(about.terminal)
    // Another terminal at the same address, or one labelled as a test since.
    if (about.created !== undefined && agent.created_ms !== undefined && agent.created_ms !== about.created) return true
    if (agent.labels?.[TEST_LABEL] === '1') return true
    if (about.terminal !== undefined && lostToRestart(agent)) return true
    // A later turn does not read this one: only `herdr.seen` does.
    if (about.kind === 'finished') return (seenTurn(agent) ?? -1) >= about.turn
    // What it asks now, told or not (muted), it asks in another turn.
    if (about.turn !== undefined && (agent.turn ?? 0) > about.turn) return true
    const now = deps.screen(pane)
    if (about.asks !== undefined && now.input) return true
    // Another question on it. One question is first known by its screen, then by its call once the
    // transcript names it: those two do not compare.
    if (about.asks !== undefined && now.asks !== undefined && !about.call === !now.call && now.asks !== about.asks) return true
    if (about.kind === 'screen') return false
    return ['working', 'idle', 'done'].includes(agent.status?.state ?? '') || deps.askedSince(pane, about.at)
  }))
}
