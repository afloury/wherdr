import { describe, expect, it, vi } from 'vitest'
import { stayGuard } from '../app/utils/whileHere'

// A navigation decided after an await runs only while the user is still on the page it started from.
describe('stayGuard', () => {
  it('runs the navigation while on the same page, drops it once the user went elsewhere', () => {
    let path = '/'
    const stay = stayGuard(() => path)
    const go = vi.fn(() => 'went')
    expect(stay(go)).toBe('went')
    path = '/settings'
    expect(stay(go)).toBeUndefined()
    expect(go).toHaveBeenCalledTimes(1)
    path = '/' // back on it: the same page again
    expect(stay(go)).toBe('went')
  })
})
