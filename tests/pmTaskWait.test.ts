import { expect, it } from 'vitest'
import { IDLE_WAIT_MS, WAIT_LEASE_MS, stallOf, taskWait } from '../shared/pm/blocked'
import { github } from '../shared/pm/examples'
import { prWaitOf, type PrState } from '../shared/pm/mechanic'
import type { Run, Task } from '../shared/pm/run'
import { planSteps, type StepState } from '../shared/pm/steps'
import { taskAgents } from '../shared/pm/taskAgents'

// github / simple: todo, work (worker), pr, review (reviewer), merge (github.merge), done.
const plan = planSteps(github, { type: 'simple' })
const URL = 'https://github.com/acme/example/pull/7'
const MIN = 60_000, now = 100 * MIN
const at = (i: number, more: Partial<StepState> = {}): StepState => ({ at: i, started: true, since: 1000, told: 1000, proofs: {}, rounds: {}, ...more })
const task = (more: Partial<Task> = {}): Task =>
  ({ id: 'CO-1', project: 'CO', title: 'Fix', description: '', type: 'simple', state: 'working', step: at(1), run: 'w', idle: 2000, links: [{ label: 'PR', url: URL }], createdAt: 1, ...more })
const check = (status: string, conclusion = '') => ({ name: 'test', status, conclusion })
const pr = (more: Partial<PrState> = {}): PrState => ({ url: URL, baseRefName: 'main', headRefOid: 'abc', statusCheckRollup: [check('IN_PROGRESS')], ...more })
const reviewed = pr({ statusCheckRollup: [check('COMPLETED', 'SUCCESS')], reviewDecision: 'REVIEW_REQUIRED' })
const read = (t: Task, p: PrState, when = now): Task => ({ ...t, prWait: prWaitOf(t, p, 'abc', when) })

it('a wait keeps when it began while it is read again, and starts anew for another reason', () => {
  const ci = read(task(), pr())
  expect(taskWait(ci, plan, now)).toEqual({ kind: 'ci', since: now })
  // Read again at once: nothing to save. Later: confirmed for longer, same start.
  expect(read(ci, pr(), now + MIN).prWait).toBe(ci.prWait)
  const later = read(ci, pr(), now + 4 * MIN)
  expect(taskWait(later, plan, now + 8 * MIN)).toEqual({ kind: 'ci', since: now })
  expect(taskWait(read(later, reviewed, now + 5 * MIN), plan, now + 5 * MIN)).toEqual({ kind: 'review', since: now + 5 * MIN })
  // No longer confirmed: over.
  expect(taskWait(ci, plan, now + 5 * MIN)).toBeUndefined()
})

it('a wait says nothing of another PR, and starts anew on another run or step', () => {
  const waits = read(task(), reviewed)
  const moved = { ...waits, links: [{ label: 'PR', url: 'https://github.com/acme/example/pull/8' }] }
  expect(taskWait(moved, plan, now)).toBeUndefined()
  expect(stallOf(moved, plan, now)?.cause).toBe('idle:1:1000')
  expect(taskWait({ ...waits, links: [] }, plan, now)).toBeUndefined()
  // The same commit, on that other PR, on another run, at another step.
  for (const [t, p] of [[moved, { ...reviewed, url: moved.links[0]!.url }], [{ ...waits, run: 'w2' }, reviewed], [{ ...waits, step: at(1, { since: 3000, told: 3000 }) }, reviewed]] as [Task, PrState][])
    expect(read(t, p, now + MIN).prWait).toMatchObject({ since: now + MIN })
})

it('after a github.pr step, the PR that step recorded is the one waited on; none recorded, the branch\'s', () => {
  const OTHER = 'https://github.com/acme/example/pull/8'
  // A worker's step after the PR step, and the merge.
  const after = [...plan.slice(0, 3), { ...plan[1]!, id: 'polish' }, ...plan.slice(3)]
  for (const i of [3, after.findIndex(s => s.action?.kind === 'github.merge')]) {
    const t = (link?: string) => task({ links: [], step: at(i, { proofs: link ? { pr: { link: `${link}/files` } } : {} }) })
    const waits = read(t(URL), pr())
    expect(taskWait(waits, after, now)?.kind).toBe('ci')
    expect(taskWait({ ...waits, step: t(OTHER).step }, after, now)).toBeUndefined()
    expect(taskWait({ ...waits, step: t().step }, after, now)?.kind).toBe('ci')
  }
  const other = read(task({ links: [], step: at(3, { proofs: { pr: { link: URL } } }) }), pr({ url: OTHER }))
  expect(stallOf(other, after, now)?.cause).toBe('idle:3:1000')
})

it('a wait is dated from when it was seen: a kept read or an old queue place confirms nothing', () => {
  const waits = read(task(), reviewed)
  for (let m = 1; m <= 9; m++) expect(read(waits, reviewed, now).prWait).toBe(waits.prWait)
  expect(taskWait(waits, plan, now + WAIT_LEASE_MS)).toBeUndefined()
  const queued = task({ step: at(3, { told: undefined }), reviewWait: 'codex', reviewWaitAt: now })
  expect(taskWait(queued, plan, now + WAIT_LEASE_MS - 1)).toEqual({ kind: 'review', since: 1000 })
  expect(taskWait(queued, plan, now + WAIT_LEASE_MS)).toBeUndefined()
  expect(taskWait({ ...queued, step: at(3, { told: undefined, since: now + 1 }) }, plan, now + 2)).toBeUndefined()
})

it('a PR with something to fix, merged or at another commit waits for nothing', () => {
  const green = [check('COMPLETED', 'SUCCESS')]
  for (const p of [
    pr({ statusCheckRollup: green }), pr({ statusCheckRollup: [check('IN_PROGRESS'), check('COMPLETED', 'FAILURE')] }),
    pr({ reviewDecision: 'CHANGES_REQUESTED' }), pr({ mergeStateStatus: 'DIRTY' }), pr({ merged: true }), pr({ headRefOid: 'def' }),
    pr({ statusCheckRollup: green, mergeStateStatus: 'BLOCKED' }),
  ]) expect(prWaitOf(task(), p, 'abc', now), JSON.stringify(p)).toBeUndefined()
})

it('a resting agent whose PR waits is not stalled; one that must act, or whose wait is over, is', () => {
  for (const p of [pr(), reviewed]) {
    const waits = read(task(), p)
    expect(stallOf(waits, plan, now)).toBeUndefined()
    expect(stallOf(waits, plan, now + 5 * MIN)?.cause).toBe('idle:1:1000')
    expect(stallOf({ ...waits, prWait: undefined }, plan, now)?.cause).toBe('idle:1:1000')
  }
  // Sent back by the review: its push's checks may run, but no review is waited for.
  const fixing = task({ step: at(1, { backFrom: 'review' }) })
  expect(stallOf(read(fixing, pr()), plan, now)).toBeUndefined()
  expect(stallOf(read(fixing, reviewed), plan, now)).toBeDefined()
  // Read at another step, attempt or run.
  const waits = read(task(), pr())
  expect(stallOf({ ...waits, run: 'w2' }, plan, now)).toBeDefined()
  expect(stallOf({ ...waits, step: at(1, { since: 3000, told: 3000 }) }, plan, 3000 + IDLE_WAIT_MS + now)).toBeDefined()
})

it('only the task\'s own worker shows the wait, and not while the user or an agent must act', () => {
  const run = (id: string, more: Partial<Run> = {}): Run => ({ id, task: 'CO-1', role: 'worker', program: 'claude', model: 'm', machine: '', worktree: '/w', branch: 'b', instructions: '/i', terminal: id, attempt: 1, state: 'running', startedAt: 1, ...more })
  const runs = [run('old', { state: 'ended' }), run('w', { startedAt: 2 }), run('r', { role: 'reviewer' })]
  const waiting = (t: Task, when = now) => Object.entries(taskAgents([t], runs, () => plan, id => id, when)).filter(([k, a]) => a.waiting && !k.includes('#')).map(([k, a]) => [k, a.waiting!.kind])
  const merging = task({ step: at(4) })
  expect(waiting(read(merging, pr()))).toEqual([['w', 'ci']])
  expect(waiting(read(merging, pr()), now + 5 * MIN)).toEqual([])
  for (const step of [at(4, { yourTurn: { reason: 'user', badge: 'Merge' } }), at(4, { agent: { kind: 'ci-to-agent', at: 1 } }), at(3)])
    expect(waiting(read(task({ step }), pr())), JSON.stringify(step)).toEqual([])
  expect(waiting({ ...read(merging, pr()), state: 'waiting', waitKind: 'question' })).toEqual([])
  // Its review waits its turn on the reviewer's account, then the reviewer has it.
  expect(waiting(task({ step: at(3, { told: undefined }), reviewWait: 'codex', reviewWaitAt: now }))).toEqual([['w', 'review']])
  expect(waiting(task({ step: at(3), reviewWait: 'codex', reviewWaitAt: now }))).toEqual([])
})
