// The inline chips under an active coordinator row (#1174): one per task of its
// project (a workspace's: its members' too) whose agent works or waits for the
// user, 'ABC-12 · work · laptop', on one line with '+n' for the rest.
import type { Pane } from '../../shared/types'
import type { TaskAgent } from '../../shared/pm/taskAgents'
import { paneGroup } from '../../shared/spaces'
import { taskProject } from './projectTabs'

// key: its task's stored id; pane: the agent's conversation, opened when no task is known for it;
// where: its machine, kept for the tooltip; title: its task's.
export interface WorkChip { key: string, task?: string, shown: string, step: string, machine: string, where: string, waiting: boolean, title: string, pane: string }

export interface ChipSource {
  agentOf: (p: Pane) => TaskAgent | undefined
  base: (p: Pane) => string // its machine's base key, as the machine tabs select
  machineLabel: (p: Pane) => string
  selection: readonly string[] | null // the machine tab's machines, null = All
}

// Waiting for the user first, then in the panes' order. A task's worker and
// reviewer make one chip, waiting if either waits. The machine part drops on a
// single machine's tab.
export function workChips(panes: readonly Pane[], projects: ReadonlySet<string>, src: ChipSource): WorkChip[] {
  const byTask = new Map<string, WorkChip>()
  const withMachine = !src.selection || src.selection.length > 1
  for (const p of panes) {
    const group = paneGroup(p)
    if (!p.task || (group !== 'working' && group !== 'blocked')) continue
    const project = taskProject(p.task)
    if (!project || !projects.has(project) || (src.selection && !src.selection.includes(src.base(p)))) continue
    const agent = src.agentOf(p), waiting = group === 'blocked'
    const had = byTask.get(p.task)
    if (had) { had.waiting ||= waiting; continue }
    const step = agent?.step ?? agent?.role ?? p.role ?? ''
    const where = src.machineLabel(p)
    byTask.set(p.task, { key: p.task, task: agent?.task, shown: agent?.shown ?? p.task, step, machine: withMachine ? where : '', where, waiting, title: agent?.title ?? '', pane: p.id })
  }
  const all = [...byTask.values()]
  return [...all.filter(c => c.waiting), ...all.filter(c => !c.waiting)]
}

// How many chips fit on one line of `room` px: all of them, else as many as
// leave room for the '+n' button (moreWidth), at least one (the component
// shrinks a first chip too wide to leave that room).
export function chipsThatFit(widths: readonly number[], room: number, gap: number, moreWidth: number): number {
  const total = widths.reduce((s, w) => s + w, 0) + gap * Math.max(0, widths.length - 1)
  if (total <= room) return widths.length
  let used = moreWidth, n = 0
  for (const w of widths) {
    if (used + w + gap > room) break
    used += w + gap
    n++
  }
  return Math.max(1, n)
}
