import type { Task } from './run'
// The user answered a task's agent directly, from its conversation (server/utils/pmReply.ts).
// Kept per coordinator (and Alfred) so its next ordinary wake says so, once.
export interface Elsewhere { task: string, shown: string, at: number, role: 'worker' | 'reviewer', said: string }
export const ELSEWHERE_KEPT = 50
export const ELSEWHERE_MAX_AGE = 7 * 24 * 3_600_000

// The list with `e` added, the oldest ones past the cap and those past the age dropped.
export function recordElsewhere(list: Elsewhere[], e: Elsewhere, now: number): Elsewhere[] {
  return [...list, e].filter(x => now - x.at <= ELSEWHERE_MAX_AGE).slice(-ELSEWHERE_KEPT)
}

// What a coordinator's next wake says of an entry (hhmm: its time, as the user's clock shows it).
export const noticeText = (e: Elsewhere, hhmm: string) => `User replied directly to ${e.shown}'s ${e.role} at ${hhmm}: ${e.said}`

// What the agent had said when the user answered it: a newer report, verdict or question ends the reply's mark.
export interface RepliedSeen { reports: number, rounds: number, reviewed?: string, question?: string }
export interface RepliedMark { at: number, role: 'worker' | 'reviewer', said: string, seen?: RepliedSeen }
type Said = Pick<Task, 'workReports' | 'question' | 'work'> & { step?: Pick<NonNullable<Task['step']>, 'reviews'> }

export const repliedSeen = (t: Said): RepliedSeen => ({
  reports: t.workReports?.length ?? 0,
  rounds: Object.values(t.step?.reviews ?? {}).reduce((n, r) => n + r.length, 0),
  ...(t.work?.reviewed ? { reviewed: t.work.reviewed } : {}),
  ...(t.question ? { question: `${t.question.length}:${t.question.slice(0, 100)}` } : {}),
})

// The reply still to show on the task: until its agent reports, gives a verdict or asks a new question after it.
export function repliedOpen(t: Said & { replied?: RepliedMark }): { at: number, role: 'worker' | 'reviewer', said: string } | undefined {
  const r = t.replied
  if (!r) return
  const was = r.seen, now = repliedSeen(t)
  if (was && (now.reports > was.reports || now.rounds > was.rounds || now.reviewed !== was.reviewed || (now.question && now.question !== was.question))) return
  return { at: r.at, role: r.role, said: r.said }
}
