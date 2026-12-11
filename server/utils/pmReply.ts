// The user answers a task's agent directly, from its conversation (prompt.post.ts). Nobody else
// would learn it, so it is told:
// - the task's log line and `Task.replied` (its sheet: "You replied to the agent at 14:05"),
// - an `Elsewhere` entry on the task's coordinator and on Alfred (shared/pm/elsewhere.ts), said in
//   their next ordinary wake (noticeLines, pmWakes.ts). It never wakes them by itself.
// Nothing here moves a task's step, guards or state, or its agent's labels.
import { MAIN } from '../../shared/pm/coordinator'
import { noticeText, recordElsewhere, repliedSeen, type Elsewhere } from '../../shared/pm/elsewhere'
import { showIds } from '../../shared/pm/projectKey'
import { isSlashCommand } from '../../shared/queuedMatch'
import { coordinatorKey } from '../../shared/pm/workspace'
import type { Run } from '../../shared/pm/run'
import type { PmStore } from './pmStore'

export const SAID_CHARS = 80
// The first words of what the user said, on one line.
export const saidOf = (text: string) => {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > SAID_CHARS ? `${one.slice(0, SAID_CHARS - 1).trimEnd()}…` : one
}

// Sends the user's message (`send`: coreSend given this beforeSend) and logs it as a reply only when
// this request typed it: not a retry of one already typed or being typed, not one held while the agent installs.
export async function sendThenLog<R>(send: (beforeSend: () => Promise<void>) => Promise<R>, before: () => Promise<void>, log: () => Promise<unknown>): Promise<R> {
  let typing = false
  const sent = await send(async () => { typing = true; await before() })
  if (typing && !(sent && typeof sent === 'object' && 'queued' in sent && sent.queued)) await log().catch(() => {})
  return sent
}

// The user's message to the agent in `terminal`: the newest run of a task there (worker or reviewer, not
// ended) only; a slash command is not a reply. Returns whether it was logged.
export async function userRepliedTo(store: PmStore, terminal: string | undefined, text: string, now = Date.now()): Promise<boolean> {
  const said = saidOf(text)
  if (!terminal || !said || isSlashCommand(text) || !(await store.enabled())) return false
  const run = (await store.runs())
    .filter(r => r.terminal === terminal && r.state !== 'ended' && (r.role === 'worker' || r.role === 'reviewer'))
    .reduce<Run | undefined>((a, r) => (!a || r.startedAt > a.startedAt || (r.startedAt === a.startedAt && r.id > a.id) ? r : a), undefined)
  if (!run) return false
  const role = run.role as 'worker' | 'reviewer'
  const task = await store.updateTask(run.task, t => ({ ...t, replied: { at: now, role, said, seen: repliedSeen(t) } }), { by: 'user', text: `you replied to the ${role}: ${said}` })
  if (!task) return false
  const projects = await store.projects()
  for (const key of new Set([coordinatorKey(task.project, projects), MAIN])) {
    const c = await store.coordinator(key)
    if (c) await store.saveCoordinator({ ...c, elsewhere: recordElsewhere(c.elsewhere ?? [], { task: task.id, shown: showIds(projects, task.id), at: now, role, said }, now) })
  }
  return true
}

const pad = (n: number) => String(n).padStart(2, '0')
export const hhmm = (at: number) => { const d = new Date(at); return `${pad(d.getHours())}:${pad(d.getMinutes())}` }

const NOTICES = 10
// What a wake tells of the entries it has not told yet (newer than `told`), one line each.
export function noticeLines(list: readonly Elsewhere[] | undefined, told = 0): string[] {
  const fresh = (list ?? []).filter(e => e.at > told)
  return [...fresh.slice(0, NOTICES).map(e => noticeText(e, hhmm(e.at))), ...(fresh.length > NOTICES ? [`and ${fresh.length - NOTICES} more direct replies of the user to tasks' agents`] : [])]
}
