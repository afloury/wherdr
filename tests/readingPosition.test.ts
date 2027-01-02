import { describe, expect, it } from 'vitest'
import { keptPosition, saveReadingPosition } from '../app/utils/readingPosition'

const box = (scrollTop: number, scrollHeight = 5000, clientHeight = 800) => ({ scrollTop, scrollHeight, clientHeight })

describe('reading position', () => {
  it('keeps the message in view and the distance from the bottom', () => {
    const message = { key: 'user:2026-01-01T00:00:00Z#0', ts: '2026-01-01T00:00:00Z', top: -54 }
    saveReadingPosition('p1', 'a.jsonl', box(3000), message)
    expect(keptPosition('p1')).toEqual({ file: 'a.jsonl', fromBottom: 2000, message })
    expect(keptPosition('p2')).toBeNull()
  })
  it('forgets the place once back at the bottom', () => {
    saveReadingPosition('p3', 'a.jsonl', box(3000), null)
    saveReadingPosition('p3', 'a.jsonl', box(4150), null)
    expect(keptPosition('p3')).toBeNull()
  })
})
