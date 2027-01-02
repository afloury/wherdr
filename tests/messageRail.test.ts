import { expect, it } from 'vitest'
import { railWeights } from '../app/utils/messageRail'

function gaps(tops: number[], height: number, hidden = 0, indices = tops.map((_, i) => i)) {
  return railWeights(indices.map(index => ({ index })), tops.map(top => ({ top })), hidden, height)
}

it('gives longer stretches more space, including before the first and after the last mark', () => {
  const [before, between, after] = gaps([100, 500], 1400)
  expect(before).toBeGreaterThan(0)
  expect(between).toBeGreaterThan(before!)
  expect(between).toBeLessThan(4 * before!)
  expect(after).toBeGreaterThan(between!)
})

it('keeps every mark in a long evenly spaced transcript, with no gap at the start', () => {
  const weights = gaps(Array.from({ length: 500 }, (_, i) => i * 100), 50000)
  expect(weights[1]).toBeGreaterThan(0)
  expect(weights).toEqual([0, ...Array(500).fill(weights[1])])
})

it('does not give one enormous reply most of the rail', () => {
  const weights = gaps([100, 200, 1000200, 1000300, 1000400, 1000500], 1000600)
  expect(weights[2]).toBeGreaterThan(weights[1]!)
  expect(weights[2]!).toBeLessThan(weights.reduce((sum, gap) => sum + gap, 0) / 2)
})

it('includes both the undrawn blocks and the measured lead-in at the rendering boundary', () => {
  const [before, short, long, crossing, measured] = gaps([-Infinity, -Infinity, -Infinity, 100], 200, 6, [0, 1, 5, 6])
  expect(before).toBe(0)
  expect(short).toBeGreaterThan(0)
  expect(long).toBeGreaterThan(short!)
  expect(crossing).toBeGreaterThan(short!)
  expect(crossing).toBeGreaterThan(measured!)
})

it('retains block spacing and the rendered tail when every mark is undrawn', () => {
  const weights = gaps([-Infinity, -Infinity], 800, 6, [1, 5])
  expect(weights).toHaveLength(3)
  expect(weights.every(w => Number.isFinite(w) && w > 0)).toBe(true)
  expect(weights[1]).toBeGreaterThan(weights[0]!)
  expect(weights[2]).toBeGreaterThan(weights[0]!)
})
