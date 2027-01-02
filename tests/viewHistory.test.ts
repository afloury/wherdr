import { afterEach, describe, expect, it, vi } from 'vitest'
import { internalBack, isDetailRoute, reachableState } from '../app/utils/viewHistory'

describe('detail history policy', () => {
  it('recognizes every detail entry point, leaving list and settings routes alone', () => {
    for (const path of ['/a/pane', '/t/tab']) expect(isDetailRoute(path)).toBe(true)
    for (const path of ['/', '/settings', '/setup']) expect(isDetailRoute(path)).toBe(false)
  })
  it('uses only an internal predecessor, otherwise Home is the fallback', () => {
    for (const back of ['/', '/settings?section=about', '/a/pane']) expect(internalBack(back)).toBe(true)
    for (const back of [null, undefined, '', '//example.test', 'https://example.test', 1]) expect(internalBack(back)).toBe(false)
  })
})

describe('state of a restored tab', () => {
  afterEach(() => vi.unstubAllGlobals())
  // behind: entries under this one, from the Navigation API or, without it, the tab's length.
  it.each([
    [1, 0, '/board', 0],
    [0, 0, null, 0],
    [2, 1, '/board', 1],
    [1, 1, null, 1], // the page under the window is there, not the one before it
    [0, 1, null, 0],
  ])('%i behind, window depth %i: back %s, depth %i', (behind, wherdrSheet, back, depth) => {
    for (const navigation of [{ currentEntry: { index: behind } }, undefined]) {
      vi.stubGlobal('window', { navigation })
      vi.stubGlobal('history', { length: navigation ? 9 : behind + 1 })
      expect(reachableState({ back: '/board', position: 2, wherdrSheet })).toEqual({ back, position: 2, wherdrSheet: depth })
    }
    expect(reachableState(null)).toBe(null)
  })
})
