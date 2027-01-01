// A stronger model for the worker once a review keeps sending the work back
// (retryWith on a verdict step). Nothing is stored on the task: which model the
// worker runs on is read from the step's send-backs each time one starts, so a
// restart, a pause or a failed start never loses or repeats the change.
import { prefOf, typeSteps, userPicked, workerPlan, type Run, type Task } from './run'
import { RETRY_FROM, retryMisfit, type Template } from './workflow'
import type { AgentRef, NamedAgent } from './namedAgents'

// Kept on a run started with a step's retryWith. own: the model it took over from. fresh: in the new conversation that `fresh` asks for.
export interface Retry { step: string, own: string, fresh?: true }
type Worker = Pick<Run, 'program' | 'agent' | 'model' | 'retry'>

// The worker to start now: workerPlan's, on the retryWith model of the review that
// sent the work back last, once it did so `from` times. Later steps keep the last
// worker's (`last`) until another review sends the work back. Never over the user's own
// pick at this step, nor when the model does not fit this task's worker or reviewer.
export function retryPlan(t: Template, task: Pick<Task, 'type' | 'prefs' | 'step' | 'picked'>, last?: Worker, named: readonly NamedAgent[] = []): AgentRef & { model: string, effort?: string, retry?: Retry } | { reason: string, misfit?: true } {
  const plan = workerPlan(t, task, named)
  const id = task.step?.backFrom ?? last?.retry?.step
  const r = id ? typeSteps(t, task.type).find(s => s.id === id)?.retryWith : undefined
  if ('reason' in plan || !id || !r || userPicked(task)) return plan
  const n = task.step?.rounds[id] ?? 0
  if (n < (r.from ?? RETRY_FROM) || retryMisfit(plan, prefOf(t, task, 'reviewModel'), r.model)) return plan
  return { ...plan, model: r.model, retry: { step: id, own: plan.model, ...(r.fresh && n >= r.fresh ? { fresh: true as const } : {}) } }
}

const sameProgram = (a: Pick<Worker, 'program' | 'agent'>, b: Pick<Worker, 'program' | 'agent'>) => a.program === b.program && a.agent === b.agent

// `next` starts in a new conversation: its review reached `fresh`, once.
export const startsFresh = (next: Pick<Worker, 'retry'>, last: Pick<Worker, 'retry'>) =>
  !!next.retry?.fresh && !(last.retry?.fresh && last.retry.step === next.retry.step)

// `next` may go on in `last`'s conversation: the same agent and model, or a model only retryWith changed.
export const sameTalk = (next: Worker, last: Worker) => sameProgram(next, last) && (next.model === last.model || !!next.retry || last.retry?.own === next.model)

// `next` replaces the running `last` at a send-back: to the stronger model, to its new
// conversation, or back to the task's own model. A fallback worker of another program stays.
export const takesOver = (next: Worker, last: Worker) =>
  sameProgram(next, last) && (startsFresh(next, last) || (next.model !== last.model && !!(next.retry || last.retry)))
