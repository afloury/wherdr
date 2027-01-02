import { expect, it } from 'vitest'
import { jumpNeighbours, pinnedMessage } from '../app/utils/messageJump'

const rows = [20, 700, 820].map(top => ({ top }))

it('pins only once the whole question has left and stops at a different turn', () => {
  const turns = [{ top: 20, bottom: 80, end: 250 }, { top: 700, bottom: 800, end: Infinity }]
  expect(pinnedMessage(turns, 79.5)).toBe(-1)
  expect(pinnedMessage(turns, 80)).toBe(0)
  expect(pinnedMessage(turns, 250)).toBe(-1)
  expect(pinnedMessage(turns, 850)).toBe(1)
})

it('does not cover a jump target rounded to a device pixel', () => {
  const turns = [{ top: -Infinity, bottom: -Infinity, end: 100.5 }, { top: 100.5, bottom: 130, end: Infinity }]
  expect(pinnedMessage(turns, 10)).toBe(0)
  expect(pinnedMessage(turns, 100)).toBe(-1)
})

it('starts at the newest message from the end and steps back and forth even when the viewport is clamped', () => {
  expect(jumpNeighbours(rows, 450, 500, -1, true).prev).toBe(2)
  expect(jumpNeighbours(rows, 450, 500, 2, true).prev).toBe(1)
  expect(jumpNeighbours(rows, 450, 500, 1, true)).toEqual({ prev: 0, next: 2 })
})

it('steps from the reading position after scrolling, without wrapping at either edge', () => {
  expect(jumpNeighbours(rows, 100, 500, -1, false)).toEqual({ prev: 0, next: 1 })
  expect(jumpNeighbours(rows, 20, 500, -1, false)).toEqual({ prev: -1, next: 1 })
  expect(jumpNeighbours(rows, 0, 500, 2, false).next).toBe(rows.length)
  expect(jumpNeighbours([], 0, 500, -1, true)).toEqual({ prev: -1, next: 0 })
})
