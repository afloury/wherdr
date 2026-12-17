// #1174: the Coordinators section's ACT · IDL · HID toggles.
import { expect, it } from 'vitest'
import { coordinatorActive, coordinatorGroup, filterByGroups, placeShown, readGroups, type CoordinatorGroup } from '../shared/pm/coordinatorFilter'

it('active: a running agent (working or waiting for the user), a task at work or waiting for the user; idle otherwise', () => {
  expect(coordinatorActive({ status: 'working' })).toBe(true)
  expect(coordinatorActive({ status: 'blocked' })).toBe(true)
  expect(coordinatorActive({ status: 'idle', working: 1 })).toBe(true)
  expect(coordinatorActive({ waiting: 2 })).toBe(true)
  expect(coordinatorActive({ status: 'idle', working: 0, waiting: 0 })).toBe(false)
  expect(coordinatorActive({})).toBe(false)
  // Hidden wins over active (one that needs the user is passed as not hidden).
  expect(coordinatorGroup(true, true)).toBe('hidden')
  expect(coordinatorGroup(false, true)).toBe('active')
  expect(coordinatorGroup(false, false)).toBe('idle')
})

it("none on: today's list without the Hidden group; else the union of the groups on, in the user's order", () => {
  const groups: Record<string, CoordinatorGroup> = { A: 'active', B: 'hidden', C: 'idle', D: 'active', E: 'hidden' }
  const list = ['A', 'B', 'C', 'D', 'E']
  const f = (on: CoordinatorGroup[]) => filterByGroups(list, on, k => groups[k]!)
  expect(f([])).toEqual(['A', 'C', 'D'])
  expect(f(['active'])).toEqual(['A', 'D'])
  expect(f(['active', 'hidden'])).toEqual(['A', 'B', 'D', 'E'])
  expect(f(['active', 'idle', 'hidden'])).toEqual(list)
})

it('a drop in a filtered list moves the rows shown among their own places; the device keeps only known groups', () => {
  expect(placeShown(['A', 'B', 'C', 'D', 'E'], ['D', 'A'])).toEqual(['D', 'B', 'C', 'A', 'E'])
  expect(readGroups('["hidden","active","nope"]')).toEqual(['active', 'hidden'])
  expect(readGroups('{')).toEqual([])
  expect(readGroups(null)).toEqual([])
})
