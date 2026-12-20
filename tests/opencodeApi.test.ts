import { describe, expect, it } from 'vitest'
import { curlConfig, runSession } from '../server/utils/opencodeApi'

describe('opencodeApi', () => {
  it('passes the password and body to curl on stdin, quoted', () => {
    expect(curlConfig({ port: 1, password: 'a"b\\c' }, { text: 'hi "x"' }))
      .toBe('user = "opencode:a\\"b\\\\c"\ndata = "{\\"text\\":\\"hi \\\\\\"x\\\\\\"\\"}"\n')
  })

  it('finds the run\'s own session: its worktree, top level, since it started, newest', () => {
    const rows = [
      { id: 'other-wt', directory: '/x', time: { created: 2000 } },
      { id: 'old', directory: '/w', time: { created: 1 } },
      { id: 'child', directory: '/w', parentID: 'mine', time: { created: 3000 } },
      { id: 'mine', directory: '/w', time: { created: 2500 } },
    ]
    expect(runSession(rows, '/w', 3000)).toBe('mine')
    expect(runSession(undefined, '/w', 0)).toBeUndefined()
  })
})
