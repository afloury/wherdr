// Display only. Keep neither the command output nor errors (which may quote it).
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { Quota, Quotas } from '../../shared/types'
import { USER_PATH_SETUP } from './agentAvailability'
import { loadSettings, onSettingsChange } from './settings'

export type OmpReading = { agent: NonNullable<Quotas['omp']>[number]['agent'], q: Quota, fingerprint: string | null }
const ACCOUNT_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0

// Account-wide limits only. Either Codex slot can be the weekly one.
function slot(agent: OmpReading['agent'], id: unknown, duration: number) {
  switch (agent) {
    case 'claude': return id === 'anthropic:5h' ? 'five' : id === 'anthropic:7d' ? 'week' : null
    case 'glm': return id === 'zai:credits:5h' ? 'five' : id === 'zai:credits:1w' ? 'week' : null
    case 'gemini': return id === 'monthly' ? 'month' : null
    case 'codex': return duration === 7 * 86400000 && (id === 'openai-codex:primary' || id === 'openai-codex:secondary') ? 'week' : null
  }
}

function parse(output: string): OmpReading[] | null {
  const reports = JSON.parse(output)?.reports
  if (!Array.isArray(reports)) return null
  const readings: OmpReading[] = []
  for (const report of reports) {
    const provider = report?.provider
    const agent = provider === 'anthropic' ? 'claude' : provider === 'openai-codex' ? 'codex'
      : provider === 'zai' ? 'glm' : provider === 'google-ai-ultra' ? 'gemini' : null
    if (!agent || !positive(report.fetchedAt) || !Array.isArray(report.limits)) continue
    const q: Quota = { at: report.fetchedAt, five: null, week: null }
    for (const limit of report.limits) {
      const fraction = limit?.amount?.usedFraction
      // Google may omit the duration. Match omp's 30-day default.
      const duration = limit?.window?.durationMs ?? (agent === 'gemini' ? 30 * 86400000 : null)
      if (!Number.isFinite(fraction) || !positive(duration)) continue
      const key = slot(agent, limit.id, duration)
      if (!key || q[key]) continue
      const reset = limit.window?.resetsAt
      q[key] = { used: Math.max(0, Math.min(100, fraction * 100)), minutes: duration / 60000, resetsAt: positive(reset) ? reset : null }
    }
    if (!q.five && !q.week && !q.month) continue
    const id = agent === 'claude' || agent === 'codex' ? report.metadata?.accountId : null
    const fingerprint = typeof id === 'string' && ACCOUNT_ID.test(id)
      ? createHash('sha256').update(`wherdr:${id}`).digest('hex').slice(0, 16) : null
    readings.push({ agent, q, fingerprint })
  }
  return readings
}

// Replace an account's whole reading, never mixing windows. Unidentified
// accounts can't be matched across polls, so replace them as a group.
function merge(previous: readonly OmpReading[], batch: OmpReading[]) {
  const known = new Map<string, OmpReading>()
  for (const group of [previous, batch]) {
    for (const r of group) {
      if (!r.fingerprint) continue
      const key = `${r.agent}:${r.fingerprint}`
      const last = known.get(key)
      if (!last || r.q.at >= last.q.at) known.set(key, r)
    }
  }
  const next = [...known.values()]
  for (const agent of ['claude', 'codex', 'glm', 'gemini']) {
    let last = 0, incoming = 0
    for (const r of previous) if (r.agent === agent && !r.fingerprint) last = Math.max(last, r.q.at)
    for (const r of batch) if (r.agent === agent) incoming = Math.max(incoming, r.q.at)
    // A successful report without Gemini (including sign-out) retires its allowance.
    if (agent === 'gemini' && !incoming) continue
    for (const r of last > incoming ? previous : batch) {
      if (r.agent === agent && !r.fingerprint) next.push(r)
    }
  }
  return next
}

let current: readonly OmpReading[] = []
export function ompReadings(): readonly OmpReading[] { return current }

let stop: (() => void) | undefined
export function startOmpQuotas() {
  if (process.env.WHERDR_OMP_QUOTAS !== '1') return
  if (stop) return stop
  let timer: NodeJS.Timeout | undefined
  let flight: AbortController | undefined
  let initial = true
  let cache: readonly OmpReading[] = []

  function poll() {
    if (flight) return
    const controller = flight = new AbortController()
    execFile('sh', ['-c', `${USER_PATH_SETUP}; exec omp usage --json`], {
      signal: controller.signal, timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, encoding: 'utf8',
    }, (error, stdout) => {
      if (flight !== controller) return
      flight = undefined
      if (error) return
      try {
        const batch = parse(stdout)
        if (batch) current = cache = merge(cache, batch)
      } catch { /* Malformed output: keep the last good readings. */ }
    })
  }

  function enable(on: boolean) {
    if (on === !!timer) return
    if (on) {
      current = cache
      timer = setInterval(poll, 10 * 60000)
      timer.unref()
      poll()
    } else {
      clearInterval(timer)
      timer = undefined
      const pending = flight
      flight = undefined
      pending?.abort()
      current = []
    }
  }

  const unsubscribe = onSettingsChange(({ showQuotas }) => {
    if (showQuotas === undefined) return
    initial = false
    enable(showQuotas !== '0')
  })
  // A later settings change wins over the startup read. Fail closed on I/O errors.
  void loadSettings().then(settings => {
    if (initial) enable(settings.showQuotas !== '0')
  }, () => {})
  return stop = function close() {
    if (stop !== close) return
    initial = false
    unsubscribe()
    enable(false)
    stop = undefined
  }
}
