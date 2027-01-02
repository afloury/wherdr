// Only structured reasons and a user step's public labels belong on a task
// agent. Neither a wait message nor an action error is a label.
import type { Card } from './board'
import type { Task, WaitKind } from './run'
import { caughtUpSettled, unmergedCommit, type PlannedStep, type YourTurn } from './steps'
import { MERGE_REFUSED } from './mergeQueue'
import { agentCatchingUp, compactEngineAction, knownRefusal, MODEL_REFUSED } from './refusal'

export type Turn = { kind: 'step', badge: string, button: string }
  | { kind: 'engine', line: string, label: string }
  | { kind: WaitKind | 'approval' | 'payment' | 'human' | 'rounds' | 'action' | 'timeout' | 'review' | 'coordinator' | 'stall' }

// The board and agent rows both hold back a gate while GitHub reads a new
// commit or the queue owns a refusal. A merge explicitly refused stays ours.
export function visibleGate(task: Task, now: number): YourTurn | undefined {
  const s = task.step
  if (!s?.yourTurn || (s.caughtUp && !caughtUpSettled(s.caughtUp, undefined, now))) return
  if (s.yourTurn.reason === 'action' && task.queue && !task.queueOut?.startsWith(MERGE_REFUSED) && (task.queue > 1 || task.queueOut)) return
  return s.yourTurn
}

export function taskTurn(human: string | undefined, ask: WaitKind | undefined, gate: YourTurn | undefined,
  holder: Card['holder'], step?: string, button?: string, current?: PlannedStep): Turn | undefined {
  if (human) {
    if (human === 'login' || human === 'passkey' || human === '2fa') return { kind: 'auth' }
    return { kind: human === 'approval' || human === 'payment' ? human : 'human' }
  }
  if (ask) return { kind: ask }
  if (!gate) return
  // The refused-action sheet offers Try again, even on a user-ended step.
  if (gate.reason === 'action' && unmergedCommit(current, gate.error))
    return { kind: 'step', badge: 'Merge the PR, then press “Try again”', button: 'Try again' }
  if (gate.reason === 'action' && gate.error) {
    const action = compactEngineAction(gate.error)
    if (action) return { kind: 'engine', ...action }
  }
  if (gate.reason === 'user') {
    if (!button) return
    // stepLabels falls back to the internal step id when there is no badge.
    const badge = gate.badge.split('\n', 1)[0]!.trim()
    return { kind: 'step', badge: badge === step ? '' : badge, button }
  }
  if (gate.reason === 'timeout' && (holder === 'reviewer' || holder === 'coordinator'))
    return { kind: holder === 'reviewer' ? 'review' : 'coordinator' }
  return { kind: gate.reason }
}

export const requestReason = {
  permission: 'Permission needed',
  auth: 'Sign-in needed',
  question: 'Question pending',
}

const lines = {
  permission: `${requestReason.permission}: allow or deny`,
  auth: `${requestReason.auth}: open sign-in`,
  question: `${requestReason.question}: reply`,
  approval: 'Approval needed: review request',
  payment: 'Payment needed: check amount',
  human: 'Help needed: open task',
  rounds: 'Review limit reached: open task',
  action: 'Step failed: retry in task',
  timeout: 'Step overdue: check task',
  review: 'Review overdue: restart review',
  coordinator: 'Step overdue: ask coordinator',
  stall: 'Agent stalled: open task',
}

export function turnLine(turn: Turn): string {
  if (turn.kind === 'engine') return turn.line
  if (turn.kind !== 'step') return lines[turn.kind]
  const { badge, button } = turn
  if (!badge || badge === button) return `Ready for you: press ${button}`
  if (badge.toLowerCase().includes(button.toLowerCase())) return badge
  return `${badge.replace(/[.,;:]$/, '')}, press ${button}`
}

// Use the board's shown badge, which may have renamed task ids. turnText
// withholds a refusal while an agent is fixing it.
export function cardTurn(c: Card, text: string | undefined): { line: string, label?: string, unknown?: true } | undefined {
  if (!text) return
  if (c.stopped) {
    const why = c.stopped.why.split('\n', 1)[0]
    return { line: `Stopped by ${c.stopped.by}${why ? `: ${why}` : ''}: choose how to resume` }
  }
  if (MODEL_REFUSED.test(text)) return { line: 'Model refused: open task' }
  const gate = c.state?.yourTurn
  const turn = taskTurn(c.needsHuman?.kind, c.asks?.kind, gate?.reason === 'user' && gate.badge !== text ? { ...gate, badge: text } : gate,
    c.holder, c.step, c.userLabel, c.state && c.plan?.[c.state.at])
  if (turn?.kind === 'engine') return turn
  if (turn?.kind === 'action') {
    const known = gate?.error && knownRefusal(gate.error, agentCatchingUp(c))
    return known ? { line: `${known.short}: retry in task` } : { line: turnLine(turn), unknown: true }
  }
  if (turn) return { line: turnLine(turn) }
  if (c.stall) return { line: `${c.stall.reason}: open task` }
  return compactEngineAction(text) ?? { line: 'Task blocked: open task' }
}
