// What a push tells about, kept with the notification a device shows: the open app
// closes it once that is read or settled (app/utils/openAlerts.ts, server/utils/alertsOver.ts).
// at: when it was sent, so that a later push about the same thing is another one.
export type AlertAbout = { at: number } & (
  // The agent its tag names (paneTag): it needs you, asks what only its screen shows, or ended this turn.
  // terminal: its herdr-core address, when the notification goes once that terminal has ended; created: that
  // terminal's start; turn: the turns it had ended; asks, call: the question on its screen (opaque: promptAsks);
  // task: the one it works for, when the notification goes once that task is done.
  | { kind: 'needs-you' | 'screen', terminal?: string, created?: number, turn?: number, asks?: string, call?: true }
  | { kind: 'finished', turn: number, terminal?: string, created?: number, task?: string }
  // The task its tag names (taskTag): stalled, needs a person now, its plan lines not ticked.
  | TaskUpdate
  // Every decision the grouped push counts (opaque keys: decisionKey).
  | { decisions: string[] }
)
export interface ShownAlert { tag: string, about: AlertAbout }

const TASK = { 'stall': 'pm-stall-', 'needs-human': 'pm-needs-human-', 'plan': 'pm-plan-' } as const
export type TaskAlert = keyof typeof TASK
// One thing told of a task. of: which one (this stall, this reminder, this plan write): reading it reads no later one.
export type TaskUpdate = { [K in TaskAlert]: { kind: K, of: string } }[TaskAlert]
const OF_MAX = 200
export const isTaskUpdate = (v: { kind?: unknown, of?: unknown } | null | undefined): v is TaskUpdate =>
  typeof v?.kind === 'string' && Object.hasOwn(TASK, v.kind) && typeof v.of === 'string' && v.of.length > 0 && v.of.length <= OF_MAX
export const taskTag = (kind: TaskAlert, id: string) => TASK[kind] + id
export const taggedTask = (kind: TaskAlert, tag: string) => tag.startsWith(TASK[kind]) ? tag.slice(TASK[kind].length) : null

const PANE = 'pane-'
export const paneTag = (pane: string) => PANE + pane
export const taggedPane = (tag: string) => tag.startsWith(PANE) ? tag.slice(PANE.length) : null

// A push holds 4 KB: a longer list is not sent, and that notification stays until swiped or replaced.
export const ABOUT_DECISIONS_MAX = 100
// Asked about in one request: each came in a push of at most 4 KB, and a request holds 256 KB.
export const ABOUT_ALERTS_MAX = 50
const TAG_MAX = 4096 // in characters: a push holds no longer one
const TERMINAL_MAX = 300
const KEY = /^[\w-]{12}$/ // decisionKey, promptAsks
const text = (v: unknown, max: number) => v === undefined || (typeof v === 'string' && v.length <= max)
const number = (v: unknown) => v === undefined || Number.isFinite(v)

export function isShownAlert(v: { tag?: unknown, about?: unknown } | null | undefined): v is ShownAlert {
  if (typeof v?.tag !== 'string' || v.tag.length > TAG_MAX || typeof v.about !== 'object' || v.about === null) return false
  const a = v.about as Record<string, unknown>
  if (!Number.isFinite(a.at)) return false
  // One kind or the other: a grouped push names no agent's need.
  if ('decisions' in a) return !('kind' in a) && Array.isArray(a.decisions) && a.decisions.length > 0 && a.decisions.length <= ABOUT_DECISIONS_MAX && a.decisions.every(k => typeof k === 'string' && KEY.test(k))
  if (isTaskUpdate(a)) return !!taggedTask(a.kind, v.tag)
  if (!text(a.terminal, TERMINAL_MAX) || !text(a.task, TERMINAL_MAX) || !number(a.created) || !number(a.turn)) return false
  if (a.asks !== undefined && (typeof a.asks !== 'string' || !KEY.test(a.asks))) return false
  if (a.call !== undefined && a.call !== true) return false
  return taggedPane(v.tag) !== null && (a.kind === 'needs-you' || a.kind === 'screen' || (a.kind === 'finished' && Number.isInteger(a.turn)))
}
