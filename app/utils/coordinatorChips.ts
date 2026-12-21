// The inline chips under an active coordinator row (#1174): one per task of its
// project (a workspace's: its members' too) whose agent works or waits for the
// user, its state square and id only (WHR-739), side by side, wrapping onto more lines.
import type { Pane } from '../../shared/types'
import type { TaskAgent } from '../../shared/pm/taskAgents'
import { paneGroup } from '../../shared/spaces'
import { taskProject } from './projectTabs'

// key: its task's stored id; pane: the agent's conversation, opened when no task is known for it;
// column, title, where (its machine): its tooltip.
export type ChipColumn = 'Working' | 'Review' | 'Your turn'
export interface WorkChip { key: string, task?: string, shown: string, column: ChipColumn, where: string, waiting: boolean, title: string, pane: string }

// Active (its chips show): its agent at work or waiting for the user (status: its
// pane's state, none while stopped or offline), its project's tasks at work
// or waiting for the user (working, waiting: the server's counts, reloaded every 30 s),
// or a live task agent of its project that works or waits (chips: workChips' count,
// so a chip shows and leaves with the task's Working card, WHR-860).
export const coordinatorActive = (s: { status?: string, working?: number, waiting?: number, chips?: number }) =>
  s.status === 'working' || s.status === 'blocked' || !!s.working || !!s.waiting || !!s.chips

export interface ChipSource {
  agentOf: (p: Pane) => TaskAgent | undefined
  base: (p: Pane) => string // its machine's base key, as the machine tabs select
  machineLabel: (p: Pane) => string
  selection: readonly string[] | null // the machine tab's machines, null = All
}

// Waiting for the user first, then in the panes' order. A task's worker and
// reviewer make one chip, waiting if either waits (Your turn), else in Review
// while its reviewer works, else Working.
export function workChips(panes: readonly Pane[], projects: ReadonlySet<string>, src: ChipSource): WorkChip[] {
  const byTask = new Map<string, WorkChip>()
  for (const p of panes) {
    const group = paneGroup(p)
    if (!p.task || (group !== 'working' && group !== 'blocked')) continue
    const project = taskProject(p.task)
    if (!project || !projects.has(project) || (src.selection && !src.selection.includes(src.base(p)))) continue
    const agent = src.agentOf(p), waiting = group === 'blocked'
    const review = agent?.role === 'review' || p.role === 'reviewer'
    const chip: WorkChip = byTask.get(p.task) ?? { key: p.task, task: agent?.task, shown: agent?.shown ?? p.task, column: 'Working', where: src.machineLabel(p), waiting: false, title: agent?.title ?? '', pane: p.id }
    chip.waiting ||= waiting
    chip.column = chip.waiting ? 'Your turn' : review || chip.column === 'Review' ? 'Review' : 'Working'
    byTask.set(p.task, chip)
  }
  const all = [...byTask.values()]
  return [...all.filter(c => c.waiting), ...all.filter(c => !c.waiting)]
}

// A coordinator row's chips: its live tasks' (workChips), shown while it is active.
export function coordinatorChips(s: { status?: string, working?: number, waiting?: number }, panes: readonly Pane[], projects: ReadonlySet<string>, src: ChipSource): WorkChip[] {
  const chips = workChips(panes, projects, src)
  return coordinatorActive({ ...s, chips: chips.length }) ? chips : []
}
