// A worker or reviewer can read its own task while its run is active. Only
// the hash survives a wherdr restart; the token goes in the terminal's env.
import { createHash, randomBytes } from 'node:crypto'
import type { PmStore } from './pmStore'

const sha = (token: string) => createHash('sha256').update(token).digest('hex')

// The run id selects one record; the remaining 26 random bytes authenticate it.
export function newRunToken(runId: string) {
  const token = runId + randomBytes(26).toString('hex')
  return { token, tokenHash: sha(token) }
}

export async function runAccess(store: PmStore, token: string): Promise<string | undefined> {
  if (!/^[0-9a-f]{64}$/.test(token)) return
  const run = await store.run(token.slice(0, 12))
  if (run && run.state !== 'ended' && run.tokenHash === sha(token)) return run.task
}
