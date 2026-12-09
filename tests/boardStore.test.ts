import { afterEach, expect, it, vi } from 'vitest'
import { DAY_MS } from '../shared/sessionLimit'

// The stored board summary follows the offline-lease rule (mayReadOffline), both ways.
const saved: unknown[] = []
const kept = { active: { projects: [], cards: [] }, done: [] }
vi.mock('../app/utils/offlineCache', () => ({
  saveBoardSummary: (b: unknown) => { saved.push(b) },
  readBoardSummary: async () => kept,
}))
const access = { value: null as string | null }
globalThis.localStorage = { getItem: () => access.value } as unknown as Storage
const { storeBoard, storedBoard } = await import('../app/composables/useBoard')

afterEach(() => { saved.length = 0 })

it('stores and reads the board summary only while the lease allows offline reading', async () => {
  const b = kept as never
  access.value = JSON.stringify({ enabled: true, expiresAt: Date.now() + DAY_MS })
  storeBoard(b)
  expect(saved).toEqual([b])
  expect(await storedBoard()).toBe(kept)
  for (const refused of [null, JSON.stringify({ enabled: true, expiresAt: Date.now() - 1 })]) {
    access.value = refused
    storeBoard(b)
    expect(await storedBoard()).toBeNull()
  }
  expect(saved).toHaveLength(1)
})
