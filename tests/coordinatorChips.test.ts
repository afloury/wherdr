// #1174: the inline chips under an active coordinator row: which show, and how many fit before '+n'.
import { expect, it } from 'vitest'
import { chipsThatFit, workChips } from '../app/utils/coordinatorChips'
import type { TaskAgent } from '../shared/pm/taskAgents'
import type { Pane } from '../shared/types'

const pane = (id: string, task: string | undefined, status: Pane['status'], machine = 'laptop', role = 'worker') =>
  ({ id, coreAddress: id, task, role, status, machine, agent: 'claude', workspace: 'w', tab: 't' }) as Pane
const agents: Record<string, TaskAgent> = {
  a: { task: 'ABC-12', shown: 'ABC-12', title: 'Fix the checkout', role: 'dev', step: 'work' },
  b: { task: 'ABC-12', shown: 'ABC-12', title: 'Fix the checkout', role: 'review', step: 'review' },
  c: { task: 'ABC-14', shown: 'ABC-14', title: 'Faster search', role: 'dev', step: 'work' },
}
const src = (selection: string[] | null) => ({ agentOf: (p: Pane) => agents[p.id], base: (p: Pane) => p.machine ?? '', machineLabel: (p: Pane) => p.machine ?? '', selection })
const panes = [
  pane('a', 'ABC-12', 'working'), pane('b', 'ABC-12', 'blocked', 'laptop', 'reviewer'),
  pane('c', 'ABC-14', 'working', 'build-server'), pane('d', 'ABC-15', 'idle'),
  pane('e', 'MOB-7', 'working', 'mac-mini'), pane('f', undefined, 'working'),
]

it('one chip per task at work or waiting, waiting first, with its step and machine', () => {
  const chips = workChips(panes, new Set(['ABC']), src(null))
  expect(chips.map(c => [c.shown, c.step, c.machine, c.waiting])).toEqual([['ABC-12', 'work', 'laptop', true], ['ABC-14', 'work', 'build-server', false]])
  expect(chips[0]).toMatchObject({ task: 'ABC-12', title: 'Fix the checkout', pane: 'a' })
  // A workspace's row: its members' tasks too.
  expect(workChips(panes, new Set(['ABC', 'MOB']), src(null)).map(c => c.shown)).toEqual(['ABC-12', 'ABC-14', 'MOB-7'])
})

it('a machine tab keeps its machines\' tasks and drops the machine part; a group tab keeps it', () => {
  expect(workChips(panes, new Set(['ABC']), src(['build-server'])).map(c => [c.shown, c.machine, c.where])).toEqual([['ABC-14', '', 'build-server']])
  expect(workChips(panes, new Set(['ABC']), src(['laptop', 'build-server'])).map(c => c.machine)).toEqual(['laptop', 'build-server'])
})

it('an agent with no task known opens its conversation', () => {
  expect(workChips([pane('z', 'ABC-20', 'working')], new Set(['ABC']), src(null))[0]).toMatchObject({ task: undefined, shown: 'ABC-20', step: 'worker', pane: 'z' })
})

it('all chips when they fit, else as many as leave room for +n, at least one', () => {
  expect(chipsThatFit([50, 50, 50], 158, 4, 30)).toBe(3)
  expect(chipsThatFit([50, 50, 50], 157, 4, 30)).toBe(2)
  expect(chipsThatFit([50, 50, 50], 100, 4, 30)).toBe(1)
  expect(chipsThatFit([200, 50], 100, 4, 30)).toBe(1)
})
