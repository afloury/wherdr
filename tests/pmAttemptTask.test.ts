import { expect, it } from 'vitest'
import { attemptTask, racing, racingRefusal, type Attempts } from '../shared/pm/attempts'
import { DEFAULT_AUTOPILOT, limitsLeft } from '../shared/pm/autopilot'
import { staleSnapshots } from '../shared/pm/context'
import { github } from '../shared/pm/examples'
import { deferRefusal } from '../shared/pm/park'
import type { Run, Task } from '../shared/pm/run'
import { initialState } from '../shared/pm/steps'
import { resumeRefusal } from '../shared/pm/stop'
import { validateTemplate } from '../shared/pm/workflow'
import { workflowChanges } from '../shared/pm/workflowChanges'

const attempts: Attempts = { from: 'c0', at: 1, by: 'user', list: [
  { key: 'a', state: 'ready', run: 'r1', branch: 'task/CO-1' },
  { key: 'b', state: 'working', run: 'r2', branch: 'task/CO-1.b', prefs: { agent: 'codex' } },
  { key: 'c', state: 'held' },
] }
const task = (o: Partial<Task> = {}): Task => ({ id: 'CO-1', project: 'CO', title: 'x', type: 'simple', state: 'working', origin: 'user', createdAt: 1, step: { ...initialState(), started: true }, attempts, ...o })
const stopped = { by: 'the user', why: 'x', at: 1 }

it('the setting: 2 to 4, and said in a workflow change', () => {
  const t = (n: unknown) => ({ ...github, taskTypes: { ...github.taskTypes, simple: { ...github.taskTypes.simple!, attempts: n as number } } })
  expect([2, 4, 1, 5, 2.5, '3', true].map(x => validateTemplate(t(x)).length)).toEqual([0, 0, 1, 1, 1, 1, 1])
  expect(workflowChanges(github, t(2)).types).toMatchObject([{ type: 'simple', fields: [{ field: 'attempts', after: '2' }] }])
})

it('each attempt still open counts in the tasks at once', () => {
  expect(limitsLeft(DEFAULT_AUTOPILOT, [task(), task({ id: 'CO-2', attempts: undefined })], [], 1).working).toBe(3)
})

it('stopped, its one way out is the archive; without attempts nothing is refused', () => {
  const t = task({ state: 'waiting', stopped }), who = { who: 'user' as const }
  expect([resumeRefusal(t, 'continue', who, undefined), deferRefusal(t, 'worker', false)]).toEqual([expect.stringContaining('runs 3 attempts'), expect.stringContaining('runs 3 attempts')])
  expect(resumeRefusal(t, 'archive', who, undefined)).toBeUndefined()
  expect(resumeRefusal({ ...t, attempts: undefined }, 'continue', who, undefined)).toBeUndefined()
})

it('an attempt is seen as the only worker of its task', () => {
  const b = attemptTask(task(), 'b')
  expect([racing(b), b.state, b.run, b.branch, b.prefs?.agent]).toEqual([false, 'working', 'r2', 'task/CO-1.b', 'codex'])
  expect(attemptTask(task(), 'c')).toMatchObject({ state: 'todo', run: undefined })
})

it('archived with none chosen, an agent on it is refused still', () => {
  expect(racingRefusal(task({ step: { ...initialState(), started: true, done: true, abandoned: true } }))).toContain('none of its 3 attempts chosen')
  expect(racingRefusal(task({ attempts: undefined }))).toBeUndefined()
})

it('the context folders of every attempt stay', () => {
  const runs = ['a', 'b'].map((x, i) => ({ id: `r${i + 1}`, task: 'CO-1', role: 'worker', variant: x, machine: 'm', state: 'ended', context: [{ dir: `/ctx/PAY/${x}` }] })) as unknown as Run[]
  expect(staleSnapshots(['/ctx/PAY/a', '/ctx/PAY/b', '/ctx/PAY/old'], '/ctx', 'm', [task()], runs)).toEqual(['/ctx/PAY/old'])
})
