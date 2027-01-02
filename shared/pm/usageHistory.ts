// The memory and processor use of coordinators and tasks over the last days: what
// the server keeps of its looks (server/utils/pmUsageHistory.ts) and what
// GET /api/pm/usage-history answers.
import type { SettingsMap } from '../settings'

const MIN = 60_000, DAY = 1440 * MIN
// The time one saved line covers.
export const USAGE_INTERVAL = 5 * MIN
export const USAGE_RANGES = { '24h': { ms: DAY }, '7d': { ms: 7 * DAY }, '30d': { ms: 30 * DAY } } as const
export type UsageRange = keyof typeof USAGE_RANGES

// The days to keep, a choice under Show memory and CPU usage on coordinators: 0, none, unless chosen.
export const USAGE_HISTORY_DAYS = [7, 14, 30] as const
export const USAGE_HISTORY_MAX_DAYS = 30
export const readHistoryDays = (raw: string | null | undefined): number => USAGE_HISTORY_DAYS.find(d => String(d) === raw) ?? 0
export const usageHistoryDays = (s: Pick<SettingsMap, 'coordinatorUsage' | 'usageHistoryDays'>) => (s.coordinatorUsage === '1' ? readHistoryDays(s.usageHistoryDays) : 0)

// One coordinator (id: its project's key) or task (id: the task's) on one machine over the period.
// cores and cpuHours (the processor time measured) missing: never read.
export interface UsageTop {
  id: string
  task?: true
  title?: string // a task's, when it still exists
  machine: string
  mb: number // average while it was read
  mbPeak: number
  cores?: number
  coresPeak?: number
  cpuHours?: number
}

// GET /api/pm/usage-history?range=24h|7d|30d
// top: everything read in the period, in every project, highest memory peak first.
export interface UsageHistory { from: number, to: number, top: UsageTop[] }
