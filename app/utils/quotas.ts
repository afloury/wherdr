// Home quotas, split between the top of the list and the machines. Pure, without Vue.
//  - An account shared by all online machines (Codex, or a single Claude
//    account): once at the top, as before.
//  - Different accounts (Claude or Codex): each machine has the table of its
//    account under its header (collapsed with it), nothing left of that agent at the top.
//  - omp's readings (optional): one for a native account takes its row when newer;
//    the others get their own rows at the top.
import type { ClaudeSetup, Quota, QuotaCredits, QuotaWindow, Quotas } from '../../shared/types'
import { defaultAccountName, sameWeeklyReset } from '../../shared/quotaAccount'
import { limitEnds, STALE_MS } from '../../shared/quotaLimit'
import installer from '../../scripts/install-claude-statusline.sh?raw'

// `account`, `name`: the account key and the user's name for it (machine rows).
// `omp`: this reading comes from omp.
export interface QuotaRow { key: string, agent: 'claude' | 'codex' | 'glm' | 'gemini', q: Quota, account?: string, name?: string, omp?: boolean }

const providerOrder = ['claude', 'codex', 'glm', 'gemini'] as const

// Machines whose Claude Code runs on API billing (usage without quota).
const claudeApiKeys = (q: Quotas) => (q.claudeSetup || []).filter(s => s.state === 'api').map(s => s.key)
// Claude shown under each machine: several accounts, or a subscription account
// next to machines on API billing.
function claudeSplit(q: Quotas) {
  const n = q.claudeAccounts?.length || 0
  return n > 1 || (n > 0 && claudeApiKeys(q).length > 0)
}

// "Claude · API usage, no quota" label instead of gauges: at the top (`key`
// null) when every machine read with a Claude reading is on API billing,
// under a machine when it is the API one among subscription machines.
export function claudeApiShown(q: Quotas | null, key: string | null, hidden: readonly string[] = []): boolean {
  if (!q || hidden.includes('claude')) return false
  const api = claudeApiKeys(q)
  if (!api.length) return false
  return key === null ? !q.claude : claudeSplit(q) && api.includes(key)
}

function splitAccounts(q: Quotas, agent: 'claude' | 'codex') {
  return agent === 'claude' ? (claudeSplit(q) ? q.claudeAccounts : undefined) : q.codexAccounts
}

// Resolve identity before choosing a snapshot. In particular, an anonymous
// reading must not bridge two different fingerprints with the same reset.
interface DisplayAccount {
  row: QuotaRow
  identified: boolean
  machines?: { key: string }[]
}

function combine(group: DisplayAccount, next: DisplayAccount, now: number) {
  const a = group.row, b = next.row
  const current = quotaKnown(a.q, now), incoming = quotaKnown(b.q, now)
  // A weekly overlay must never hide an active Codex limit or short window.
  const live = (row: QuotaRow) => {
    const { five, at } = row.q
    return row.agent === 'codex' && !row.omp && ((limitEnds(row.q) ?? 0) > now || (five?.resetsAt ?? (five ? at + five.minutes * 60000 : 0)) > now)
  }
  const prefer = a.omp && live(b) ? true : b.omp && live(a) ? false : incoming !== current ? incoming : b.q.at > a.q.at
  if (prefer) {
    a.q = b.q
    if (b.omp) a.omp = true
    else delete a.omp
  }
  if (next.machines) {
    group.machines = group.machines ? group.machines.concat(next.machines) : next.machines
    a.account ??= b.account
    a.name ??= b.name
  }
}

// The same projection handles a cached Home response and a fresh one. Never
// change the account table used by scheduling or combine individual windows.
export function homeQuotaRows(q: Quotas | null, hidden: readonly string[], layout: 'classic' | 'cards', now: number) {
  const top: QuotaRow[] = []
  const machines = new Map<string, QuotaRow[]>()
  if (!q) return { top, machines }
  for (const agent of providerOrder) {
    if (agent === 'gemini' ? layout === 'classic' : hidden.includes(agent)) continue
    const groups: DisplayAccount[] = []
    const anonymous: DisplayAccount[] = []
    function add(entry: DisplayAccount) {
      const { account } = entry.row
      const match = account && groups.find(g => g.row.account === account)
      if (match) combine(match, entry, now)
      else if (entry.identified) groups.push(entry)
      else anonymous.push(entry)
    }
    if (agent === 'claude' || agent === 'codex') {
      const split = splitAccounts(q, agent)
      if (split?.length) {
        for (const { machines, key: account, name, ...quota } of split) {
          const identified = !!account && !/:(reset|machine)-/.test(account) && !q.accounts?.find(a => a.key === account)?.unidentified
          add({ row: { key: agent, agent, q: quota, account, name }, identified, machines })
        }
      } else if (q[agent]) {
        const a = q.accounts?.find(a => a.program === agent)
        add({ row: { key: agent, agent, q: q[agent], account: a?.key }, identified: !!a && !a.unidentified && !/:(reset|machine)-/.test(a.key) })
      }
    }
    if (q.omp && !hidden.includes('omp')) {
      for (const [i, r] of q.omp.entries()) {
        if (r.agent !== agent) continue
        add({ row: { key: `omp:${agent}:${i}`, agent, q: r.q, omp: true, account: r.account },
          identified: !!r.account || !!r.identified || agent === 'glm' || agent === 'gemini' })
      }
    }
    for (const entry of anonymous) {
      const reset = entry.row.q.week?.resetsAt
      const match = reset && groups.find(g => g.row.q.week?.resetsAt && sameWeeklyReset(reset, g.row.q.week.resetsAt))
      if (match) {
        // Keep the native position even when the identified reading came from omp.
        if (!entry.row.omp && !entry.machines) match.row.key = agent
        combine(match, entry, now)
      } else groups.push(entry)
    }
    for (const { row, machines: members } of groups) {
      if (!members) {
        if (row.key === agent || layout === 'classic') delete row.account
        top.push(row)
        continue
      }
      // Legacy cached machine readings may predate account keys.
      if (!row.account && members.length > 1) row.account = `${agent}:machine-${members[0]!.key || 'local'}`
      for (const { key } of members) {
        const rows = machines.get(key) ?? []
        rows.push({ ...row, key: `${agent}:${key}` })
        machines.set(key, rows)
      }
    }
  }
  return { top, machines }
}

export function quotaRows(q: Quotas | null, hidden: readonly string[] = [], now = Date.now(), layout: 'classic' | 'cards' = 'classic'): QuotaRow[] {
  return homeQuotaRows(q, hidden, layout, now).top
}

export function machineQuotaRows(q: Quotas | null, key: string, hidden: readonly string[] = [], now = Date.now()): QuotaRow[] {
  return homeQuotaRows(q, hidden, 'classic', now).machines.get(key) ?? []
}

// Machine quotas below the shared ones: one block per account, titled with
// its name and listing the machines that share it, so a shared account shows
// its numbers once. A machine whose account is unknown (no account key, or
// Claude on API billing) keeps its own block, titled with its name.
export interface QuotaBlock { key: string, title: string, machines: string[], rows: QuotaRow[], api: boolean }
export function quotaBlocks(machines: readonly { key: string, name: string, quotas: readonly QuotaRow[], api: boolean }[]): QuotaBlock[] {
  const blocks: QuotaBlock[] = []
  const byAccount = new Map<string, QuotaBlock>()
  for (const m of machines) {
    const own: QuotaRow[] = []
    for (const r of m.quotas) {
      if (!r.account) { own.push(r); continue }
      const b = byAccount.get(r.account)
      if (b) { if (!b.machines.includes(m.name)) b.machines.push(m.name); continue }
      const block = { key: r.account, title: r.name || defaultAccountName(r.account), machines: [m.name], rows: [r], api: false }
      byAccount.set(r.account, block)
      blocks.push(block)
    }
    if (own.length || m.api) blocks.push({ key: `machine:${m.key}`, title: m.name, machines: [], rows: own, api: m.api })
  }
  // Claude blocks first (an API billing label is Claude's), then Codex.
  const codexOnly = (b: QuotaBlock) => (!b.api && b.rows.every(r => r.agent === 'codex') ? 1 : 0)
  return blocks.sort((a, b) => codexOnly(a) - codexOnly(b))
}

// A machine bar tab showing one machine: the shared rows and that machine's
// own rows together, Claude first, then Codex.
export function tabQuotaRows(top: readonly QuotaRow[], machine: readonly QuotaRow[]): QuotaRow[] {
  const rows = [...top, ...machine]
  return rows.sort((a, b) => providerOrder.indexOf(a.agent) - providerOrder.indexOf(b.agent))
}

// Cards span all selected machines, with no machine headers. Only a known
// account (or the same machine row in multiple sessions) can be merged.
export function quotaCardRows(top: readonly QuotaRow[], machines: readonly { quotas: readonly QuotaRow[] }[]): QuotaRow[] {
  const rows = new Map<string, QuotaRow>()
  function add(row: QuotaRow) {
    const key = row.account ?? row.key
    const current = rows.get(key)
    if (!current || current.q.at < row.q.at) rows.set(key, row)
  }
  for (const row of top) add(row)
  for (const machine of machines) for (const row of machine.quotas) add(row)
  return [...rows.values()].filter(r => r.q.week ?? r.q.month ?? r.q.limited)
    .sort((a, b) => providerOrder.indexOf(a.agent) - providerOrder.indexOf(b.agent))
}

// Claude quota status line of a machine (key '' = local), as the server read it.
export function claudeSetupOf(q: Quotas | null, key: string): ClaudeSetup | null {
  return q?.claudeSetup?.find(s => s.key === key) || null
}

// Something to offer for a machine with Claude: install (`missing`) or update
// (`outdated`), unless declined or skipped. Never a block in the home list:
// an item of the machine's "…" menu and a step of the setup guide.
export function claudeSuggestion(q: Quotas | null, key: string, hasClaude: boolean, hidden: readonly string[] = []): ClaudeSetup | null {
  if (!hasClaude || hidden.includes('claude')) return null
  const s = claudeSetupOf(q, key)
  return s && (s.state === 'missing' || s.state === 'outdated') && !s.dismissed ? s : null
}

// Self-contained command to paste into a terminal on the machine: the install
// script (status line included) passed to sh, identical everywhere.
export const claudeInstallCommand = `sh <<'WHERDR_INSTALL'\n${installer.trimEnd()}\nWHERDR_INSTALL\n`

// Remaining share (%); window already reset since the reading: everything is back.
export function quotaLeft(w: QuotaWindow, now: number) {
  if (w.resetsAt && w.resetsAt <= now) return 100
  return Math.round(100 - w.used)
}
// Settings → Appearance → Quotas: remaining share (default, like Codex) or used
// share (like Claude, 100 % for an exhausted window).
export type QuotaDisplay = 'left' | 'used'
export function readQuotaDisplay(raw: string | null): QuotaDisplay {
  return raw === 'used' ? 'used' : 'left'
}
// Percentage shown (number and bar); the alert (`quotaLevel`) always follows
// what remains.
export function quotaShown(w: QuotaWindow, now: number, display: QuotaDisplay) {
  const l = quotaLeft(w, now)
  return display === 'used' ? 100 - l : l
}
export const quotaLevel = (w: QuotaWindow, now: number) => {
  const l = quotaLeft(w, now)
  return l <= 15 ? 'hi' : l <= 40 ? 'mid' : 'lo'
}

// Reading older than an hour: numbers to take with caution (one rule, shared/quotaLimit.ts).
export { STALE_MS }

// A window whose value is no longer known: reset since the reading, read
// longer ago than the window lasts, or exhausted when read over STALE_MS ago
// (the provider may have reset it early, like a stale "limit reached"). Its
// bar shows dashed and `?` stands for the number, with how to refresh it in a
// tooltip (QuotaStrip).
export const windowStale = (w: QuotaWindow, at: number, now: number) =>
  Boolean(w.resetsAt && w.resetsAt <= now) || (w.minutes > 0 && now - at > w.minutes * 60000) || (w.used >= 100 && now - at > STALE_MS)

export function quotaKnown(q: Quota, now: number) {
  const w = q.week ?? q.month
  return !!w && !w.fresh && now - q.at <= STALE_MS && !windowStale(w, q.at, now)
}

// Period ending at the reported reset, in days.
export function quotaPeriodDays(w: QuotaWindow, period: 'week' | 'month'): number {
  if (period === 'month' && w.resetsAt && (!w.minutes || w.minutes === 43200)) {
    // ompQuotas substitutes 30 days when Gemini omits the duration. Count back
    // one UTC calendar month, clamping the reset day to the previous month's end.
    const start = new Date(w.resetsAt)
    const day = start.getUTCDate()
    start.setUTCDate(0)
    start.setUTCDate(Math.min(day, start.getUTCDate()))
    return (w.resetsAt - start.getTime()) / 86_400_000
  }
  return w.minutes / 1440 || (period === 'week' ? 7 : 0)
}

export function quotaPeriodPassed(w: QuotaWindow, now: number, period: 'week' | 'month'): number | null {
  if (!w.resetsAt) return null
  const duration = quotaPeriodDays(w, period) * 86_400_000
  if (!(duration > 0)) return null
  return Math.max(0, Math.min(100, (1 - (w.resetsAt - now) / duration) * 100))
}

// Spend the remaining share evenly until reset. A partial last day can
// spend only what remains. Keep tiny positive budgets for the "<1%" label.
export function quotaDailyBudget(w: QuotaWindow, at: number, now: number): number | null {
  if (!w.resetsAt || w.fresh || now - at > STALE_MS || windowStale(w, at, now)) return null
  const days = Math.max(1, (w.resetsAt - now) / 86_400_000)
  const daily = Math.max(0, 100 - w.used) / days
  return Math.round(daily) || daily
}

// "120 credits", "unlimited credits", "credits" (no balance given).
export const creditsText = (c: QuotaCredits) =>
  c.unlimited ? 'unlimited credits' : c.balance === null ? 'credits' : `${c.balance.toLocaleString('en-US', { maximumFractionDigits: 2 })} credits`

// Reset time: the time alone within the next 24 h (even the
// next day: "00:00" and not "Sun 00:00", which looks like the weekly one),
// with the day beyond that. `null`: already reset; '': unknown.
export function resetText(w: QuotaWindow, now: number, locale: string, style: 'full' | 'card' = 'full'): string | null {
  if (!w.resetsAt) return ''
  if (w.resetsAt <= now) return null
  const d = new Date(w.resetsAt)
  const time = d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  if (style === 'card') {
    const day = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
    const days = (day(d) - day(new Date(now))) / 86400000
    if (!days) return time
    const date = d.toLocaleDateString(locale, days >= 7 ? { month: 'short', day: 'numeric' } : { weekday: 'short' })
    return `${date} ${time}`
  }
  return w.resetsAt - now < 86400000 ? time : `${d.toLocaleDateString(locale, { weekday: 'short' })} ${time}`
}

// Machines listed in Settings › Agents › Claude quotas and the setup guide:
// those where Claude is installed, and those whose status line was found
// anyway. `setup` null: not read (offline, read failed, not loaded yet).
export interface ClaudeSetupRow { key: string, name: string, online: boolean, setup: ClaudeSetup | null }
export function claudeSetupRows(q: Quotas | null, machines: readonly { key: string, name: string, online: boolean, kinds: readonly string[] }[]): ClaudeSetupRow[] {
  return machines.flatMap((m) => {
    const setup = m.online ? claudeSetupOf(q, m.key) : null
    if (!m.kinds.includes('claude') && (!setup || setup.state === 'missing')) return []
    return [{ key: m.key, name: m.name, online: m.online, setup }]
  })
}
