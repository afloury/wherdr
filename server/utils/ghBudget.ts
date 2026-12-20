// GitHub calls under load (WHR-796; ideas from orca, MIT, and Kandev, ideas
// only). Every script that runs gh goes through here (actionShell):
// - one blocked-until per machine and quota bucket (core, graphql, search): a
//   rate limit blocks the bucket until GitHub's stated wait, the spent quota's
//   reset (one shared `gh api rate_limit` probe, which costs no quota) or a
//   minute for a secondary limit; while blocked, a call fails at once without
//   running gh, saying "retry after N", which pmActions.ts run waits out;
// - at most GH_SLOTS scripts at once, one kept for what the user does;
// - a read already running with the same arguments is joined, not run twice.
import { GH_READS, RATE_LIMITED, SCRIPT, SECONDARY_LIMIT, allText, type ShellResult } from '../../shared/pm/actions'

type Shell = (script: string, args: string[], input?: string) => Promise<ShellResult>
export type Bucket = 'core' | 'graphql' | 'search'
export type Priority = 'user' | 'background'

export const GH_SLOTS = 4
const MIN_WAIT_MS = 30_000, MAX_WAIT_MS = 60 * 60_000, SECONDARY_MS = 60_000

// The buckets a script's gh calls spend: gh api and gh run on REST (core), gh
// api graphql and the porcelain (pr, repo, issue) on GraphQL, gh search on
// search. `gh api rate_limit` spends none. No gh call: none, the script runs as is.
export function buckets(script: string): Bucket[] {
  const b = new Set<Bucket>()
  for (const [, cmd, arg] of script.matchAll(/\bgh\s+(api|run|search|pr|repo|issue|release)\b\s*(\S*)/g)) {
    if (cmd === 'api') { if (arg !== 'rate_limit') b.add(arg === 'graphql' ? 'graphql' : 'core') }
    else b.add(cmd === 'search' ? 'search' : cmd === 'run' || cmd === 'release' ? 'core' : 'graphql')
  }
  return [...b]
}

// The buckets a rate limit stopped: all of the machine's for a secondary one
// (it counts every call), GraphQL's when gh says so, else the script's REST ones.
export function limited(text: string, used: Bucket[]): Bucket[] {
  if (SECONDARY_LIMIT.test(text)) return ['core', 'graphql', 'search']
  if (/graphql/i.test(text)) return ['graphql']
  const rest = used.filter(b => b !== 'graphql')
  return rest.length ? rest : used
}

const blocked = new Map<string, number>() // machine|bucket → until (ms)
const slots = { used: 0, queue: [] as { prio: Priority, go: () => void }[] }
const reads = new Map<string, Promise<ShellResult>>()
const probes = new Map<string, Promise<number | undefined>>()

// Tests: a fresh budget.
export function resetGhBudget() { blocked.clear(); reads.clear(); probes.clear(); slots.used = 0; slots.queue = [] }

// How long the machine's buckets stay blocked from now, 0 when free.
export function blockedFor(on: string | undefined, used: Bucket[], now = Date.now()) {
  return Math.max(0, ...used.map(b => (blocked.get(`${on ?? ''}|${b}`) ?? 0) - now))
}

// A slot: the user may take the last one, background work leaves it free.
// Waiters go user first, then in order.
function take(prio: Priority): Promise<() => void> {
  const release = () => {
    slots.used--
    const i = slots.queue.findIndex(w => w.prio === 'user'), next = i >= 0 ? i : slots.queue.findIndex(() => slots.used < GH_SLOTS - 1)
    if (next >= 0) slots.queue.splice(next, 1)[0]!.go()
  }
  const free = () => slots.used < (prio === 'user' ? GH_SLOTS : GH_SLOTS - 1)
  if (free()) { slots.used++; return Promise.resolve(release) }
  return new Promise(r => slots.queue.push({ prio, go: () => { slots.used++; r(release) } }))
}

// The wait a rate limit sets: GitHub's Retry-After, a spent quota's reset
// (probed once per machine at a time), else a minute, ±25%; 30 s to 1 h.
async function limitWait(sh: Shell, on: string | undefined, text: string, now: number) {
  const after = /retry[- ]after:?\s*(\d+)/i.exec(text)?.[1]
  let ms = after ? Number(after) * 1000 : 0
  if (!ms && !SECONDARY_LIMIT.test(text)) {
    const key = on ?? ''
    const p = probes.get(key) ?? sh(SCRIPT.rateReset, []).then(r => Number(r.code === 0 ? r.out.trim().split('\n').pop() : '') || undefined, () => undefined)
      .finally(() => probes.delete(key))
    probes.set(key, p)
    const reset = await p
    if (reset) ms = reset * 1000 - now + 5_000
  }
  if (!ms) ms = SECONDARY_MS * (0.75 + Math.random() / 2)
  return Math.min(Math.max(ms, MIN_WAIT_MS), MAX_WAIT_MS)
}

// The machine's shell with the budget around every gh script.
export function budgeted(sh: Shell, on: string | undefined, prio: Priority = 'background'): Shell {
  return (script, args, input) => {
    const used = buckets(script)
    if (!used.length) return sh(script, args, input)
    const key = GH_READS.has(script) ? JSON.stringify([on, script, args, input]) : undefined
    const joined = key && reads.get(key)
    if (joined) return joined
    const p = (async (): Promise<ShellResult> => {
      const wait = blockedFor(on, used)
      if (wait) return { code: 1, out: `GitHub rate limit: gh not run, retry after ${Math.ceil(wait / 1000)} s` }
      const release = await take(prio)
      let r: ShellResult
      try { r = await sh(script, args, input) } finally { release() }
      const text = allText(r)
      if (r.code === 0 || !RATE_LIMITED.test(text)) return r
      const now = Date.now(), ms = await limitWait(sh, on, text, now)
      for (const b of limited(text, used)) blocked.set(`${on ?? ''}|${b}`, Math.max(blocked.get(`${on ?? ''}|${b}`) ?? 0, now + ms))
      return { ...r, err: [r.err, `retry after ${Math.ceil(ms / 1000)} s`].filter(Boolean).join('\n') }
    })()
    if (key) { reads.set(key, p); void p.finally(() => reads.delete(key)).catch(() => {}) }
    return p
  }
}
