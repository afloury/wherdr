import { expect, it } from 'vitest'
import { backAction } from '../app/utils/homeBack'

it.each([
  ['/a/w1%3Ap1', '/', 'home'],
  ['/a/w1%3Ap1', '/a/w1%3Ap2', 'home'],
  ['/a/w1%3Ap1', '/board?task=WH-3', 'home'],
  ['/a/w1%3Ap1', '/t/w1%3At1', 'home'],
  ['/board', '/settings?section=projects', 'home'],
  ['/board?project=CO', '/board', 'home'],
  // The task sheet is on top of its page.
  ['/board?task=WH-3', '/board', 'step'],
  ['/board?project=CO&task=WH-3', '/board?project=CO', 'step'],
  ['/a/w1%3Ap1?task=WH-3', '/a/w1%3Ap1', 'step'],
  ['/board?task=WH-3', '/', 'close'],
  ['/a/w1%3Ap1?task=WH-3', '/board', 'close'],
  // Every other page keeps the previous page.
  ['/settings?section=phone', '/board', 'step'],
  ['/t/w1%3At1', '/a/w1%3Ap1', 'step'],
  ['/?task=WH-3', '/', 'step'],
  ['/', '/a/w1%3Ap1', 'step'],
] as const)('back from %s to %s: %s', (from, to, action) => {
  expect(backAction(from, to)).toBe(action)
})
