// Continue with another agent (WHR-944): a task's worker or reviewer on a usage
// limit hands its step to another agent through the existing actions: the
// limited one stops (task stop), the task's agent changes (task edit --agent,
// with the workflow's model for that program), and the task goes on (Continue)
// in the same worktree, in a new conversation told that the earlier work is there.
import { HerdrError } from './herdr'
import type { PmLaunchDeps } from './pmLaunch'
import { currentStep } from '../../shared/pm/steps'
import { modelRefusal, taskPlan, type Run, type Task } from '../../shared/pm/run'
import type { NamedAgent } from '../../shared/pm/namedAgents'

export const LIMIT_WHY = 'usage limit'
export interface SwitchDeps {
  store: PmLaunchDeps['store']
  named: () => Promise<NamedAgent[]>
  // Its pane shows a live usage limit.
  limited: (terminal: string) => boolean
  // The user's Stop (why: LIMIT_WHY), then Continue.
  stop: (id: string) => Promise<Task>
  resume: (id: string) => Promise<Task>
}

// Tasks whose switch runs (its stop, or its start): a second click is refused.
const moving = new Set<string>()

// Answers once the limited agent stopped and the agent changed; the start goes on behind.
export async function switchAgent(deps: SwitchDeps, id: unknown, role: unknown, agent: unknown): Promise<Task> {
  const { store } = deps
  const task = await store.task(id)
  if (!task) throw new HerdrError('not_found', 'Unknown task')
  if (role !== 'worker' && role !== 'reviewer') throw new HerdrError('bad_input', 'role: worker or reviewer')
  if (typeof agent !== 'string' || !agent.trim()) throw new HerdrError('bad_input', 'agent: a program or a named agent')
  if (moving.has(task.id) || task.step?.acting) throw new HerdrError('refused', `${task.id} is moving: try again in a moment`)
  if (!task.step?.started || task.step.done) throw new HerdrError('refused', `${task.id} is not at a step`)
  const run: Run | undefined = (await store.runs()).filter(r => r.task === task.id && r.role === role).sort((a, b) => b.startedAt - a.startedAt)[0]
  const live = run && run.state !== 'ended' && run.terminal ? run.terminal : undefined
  if (!(live && deps.limited(live)) && task.stopped?.why !== LIMIT_WHY) throw new HerdrError('refused', `${task.id}'s ${role} is not on a usage limit`)
  const p = (await store.projects()).find(x => x.key === task.project)
  const t = p ? await store.workflow(p.key) : null
  if (!t) throw new HerdrError('refused', `${task.id}'s project has no workflow`)
  if (currentStep(taskPlan(t, task, p), task.step)?.holder !== role) throw new HerdrError('refused', `${task.id} is at a step its ${role} does not hold`)
  // The workflow's model for the new agent's program, as task edit --agent picks it.
  const [a, m] = role === 'worker' ? ['agent', 'model'] as const : ['reviewAgent', 'reviewModel'] as const
  const prefs = await store.taskPrefs({ ...task.prefs, [a]: agent.trim(), [m]: '' })
  const misfit = modelRefusal(t, { type: task.type, prefs }, await deps.named())
  if (misfit) throw new HerdrError('refused', misfit)
  const from = run ? run.agent || run.program : 'its agent'
  moving.add(task.id)
  let saved: Task | null
  try {
    if (!task.stopped) await deps.stop(task.id)
    saved = await store.updateTask(task.id, x => ({ ...x, prefs }), { by: 'user', text: `switched the ${role} from ${from} to ${agent.trim()} (${LIMIT_WHY}), in a new conversation` })
  } catch (e) {
    moving.delete(task.id)
    throw e
  }
  void deps.resume(task.id)
    .catch(async (e: Error) => { const x = await store.task(task.id); if (x) await store.logTask(x, 'engine', `could not start ${agent.trim()}: ${e.message}`) })
    .catch(() => {})
    .finally(() => moving.delete(task.id))
  return saved ?? task
}
