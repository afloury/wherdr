import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { hasCommands } from './helpers/commands'
import type { Quotas } from '../shared/types'
import { readClaude, mergeQuotas, homeQuotaDisplay } from '../server/utils/quotas'
import { localFs } from '../server/utils/fsx'
import { claudeInstallCommand, claudeSetupOf, claudeSetupRows, claudeSuggestion, machineQuotaRows, quotaBlocks, quotaCardRows, quotaLeft, quotaRows, resetText, tabQuotaRows, type QuotaRow } from '../app/utils/quotas'

// The install command passes settings.json to python3 (missing from node:22-alpine).
const hasPython = hasCommands('python3')
const five = (used: number) => ({ used, resetsAt: 2000, minutes: 300 })

describe('quota split (top / machines)', () => {
  it('machine quotas: one block per account listing its machines, unknown accounts in their own block, Claude first', () => {
    const q: Quotas = {
      claude: null, codex: null,
      claudeAccounts: [
        { five: five(10), week: null, at: 1, key: 'claude:aaaa1111', machines: [{ key: '', label: 'Local' }, { key: 'b', label: 'machine-b' }] },
        { five: five(20), week: null, at: 1, key: 'claude:bbbb2222', name: 'Work', machines: [{ key: 'c', label: 'machine-c' }] },
      ],
      codexAccounts: [{ five: five(30), week: null, at: 1, key: 'codex:cccc3333', machines: [{ key: '', label: 'Local' }, { key: 'b', label: 'machine-b' }] }],
    }
    const m = (key: string, name: string, api = false) => ({ key, name, quotas: machineQuotaRows(q, key), api })
    // An offline-cached row without an account key: its machine's own block.
    const legacy = { key: 'd', name: 'machine-d', quotas: [{ key: 'claude:d', agent: 'claude' as const, q: { five: five(5), week: null, at: 1 } }], api: false }
    const blocks = quotaBlocks([m('', 'Local'), m('b', 'machine-b'), m('c', 'machine-c'), m('e', 'machine-e', true), legacy])
    expect(blocks.map(b => [b.key, b.title, b.machines, b.rows.map(r => r.q.five!.used), b.api])).toEqual([
      ['claude:aaaa1111', 'Claude aaaa', ['Local', 'machine-b'], [10], false],
      ['claude:bbbb2222', 'Work', ['machine-c'], [20], false],
      ['machine:e', 'machine-e', [], [], true],
      ['machine:d', 'machine-d', [], [5], false],
      ['codex:cccc3333', 'Codex cccc', ['Local', 'machine-b'], [30], false],
    ])
    expect(quotaBlocks([m('x', 'machine-x')])).toEqual([])
  })
  it('a tab showing one machine: shared and own rows together, Claude then Codex', () => {
    const q: Quotas = {
      claude: null, codex: { five: five(40), week: null, at: 2 },
      claudeAccounts: [
        { five: five(10), week: null, at: 1, account: 'a', machines: [{ key: '', label: 'Server' }] },
        { five: five(20), week: null, at: 1, account: 'b', machines: [{ key: 'laptop', label: 'Laptop' }] },
      ],
    }
    expect(quotaRows(q).map(r => r.key)).toEqual(['codex'])
    expect(tabQuotaRows(quotaRows(q), machineQuotaRows(q, 'laptop')).map(r => r.key)).toEqual(['claude:laptop', 'codex'])
    expect(tabQuotaRows(quotaRows(q), [])).toEqual(quotaRows(q))
  })
  it('a single account: Claude and Codex at the top, nothing under the machines', () => {
    const q: Quotas = { claude: { five: five(10), week: null, at: 1 }, codex: { five: five(40), week: null, at: 2 } }
    expect(quotaRows(q).map(r => r.key)).toEqual(['claude', 'codex'])
    expect(machineQuotaRows(q, '')).toEqual([])
    expect(quotaRows(null)).toEqual([])
    expect(quotaRows(q, ['claude']).map(r => r.key)).toEqual(['codex'])
    expect(quotaRows(q, ['codex']).map(r => r.key)).toEqual(['claude'])
    expect(quotaRows(q, ['claude', 'codex'])).toEqual([])
  })

  it('different accounts: Codex (shared) at the top, each machine\'s Claude account under it', () => {
    const q: Quotas = {
      claude: { five: five(30), week: null, at: 3 },
      codex: { five: five(40), week: null, at: 2 },
      claudeAccounts: [
        { five: five(10), week: null, at: 1, machines: [{ key: '', label: 'host-a' }, { key: '0c1d2e3f', label: 'Workstation' }] },
        { five: five(30), week: null, at: 3, machines: [{ key: '0a1b2c3d', label: 'Laptop' }] },
      ],
    }
    expect(quotaRows(q).map(r => r.key)).toEqual(['codex'])
    const mac = machineQuotaRows(q, '0a1b2c3d')
    expect(mac.map(r => [r.agent, r.q.five!.used])).toEqual([['claude', 30]])
    expect(mac[0]!.q).not.toHaveProperty('machines')
    // Same account on two machines out of three: under each of the two.
    expect(machineQuotaRows(q, '')[0]!.q.five!.used).toBe(10)
    expect(machineQuotaRows(q, '0c1d2e3f')[0]!.q.five!.used).toBe(10)
    expect(machineQuotaRows(q, 'deadbeef')).toEqual([])
    expect(quotaRows(q, ['codex'])).toEqual([])
    expect(machineQuotaRows(q, '0a1b2c3d', ['claude'])).toEqual([])
    expect(machineQuotaRows(q, '', ['codex']).map(r => r.agent)).toEqual(['claude'])
  })

  it('remaining share: window reset since the reading = 100 %', () => {
    expect(quotaLeft(five(62.4), 1000)).toBe(38)
    expect(quotaLeft(five(62.4), 3000)).toBe(100)
  })
})

describe('Home weekly account matching', () => {
  const now = 1_800_000_000_000
  const reset = now + 86400000
  const week = (used: number, resetsAt = reset) => ({ used, resetsAt, minutes: 10080 })
  const stale = { five: five(50), week: week(80), at: now - 7200000 }
  const current = { five: null, week: week(29), at: now - 60000 }

  it.each(['claude', 'codex'] as const)('collapses a cached stale %s row and its fresh overlay in either layout', (agent) => {
    const q: Quotas = { claude: null, codex: null, [agent]: stale,
      accounts: [{ program: agent, key: `${agent}:reset-mon08`, machines: [''] }],
      omp: [{ agent, q: current }] }
    for (const layout of ['cards', 'classic'] as const) {
      expect(quotaRows(q, [], now, layout).map(r => r.q)).toEqual([current])
      expect(quotaRows(q, ['omp'], now, layout).map(r => r.q)).toEqual([stale])
    }
  })

  it('keeps the whole known reading over a newer unknown, and one unknown when neither is known', () => {
    const unknown = { five: null, week: { ...week(0), fresh: true }, at: now }
    const q: Quotas = { claude: current, codex: null,
      accounts: [{ program: 'claude', key: 'claude:aaaa1111', machines: [''] }],
      omp: [{ agent: 'claude', account: 'claude:aaaa1111', q: unknown }] }
    expect(quotaRows(q, [], now).map(r => r.q)).toEqual([current])
    expect(quotaRows({ ...q, claude: stale }, [], now).map(r => r.q)).toEqual([unknown])
    expect(quotaRows({ ...q, claude: { ...current, at: now, five: five(12) }, omp: [{ agent: 'claude', account: 'claude:aaaa1111', q: current }] })[0]!.q.five).toEqual(five(12))
  })

  it('matches across weeks at five minutes, not beyond or without reset evidence', () => {
    for (const [delta, count] of [[300000, 1], [-300000, 1], [300001, 2]] as const) {
      const q: Quotas = { claude: { ...stale, week: week(80, reset - 604800000 + delta) }, codex: null, omp: [{ agent: 'claude', q: current }] }
      expect(quotaRows(q, [], now)).toHaveLength(count)
    }
    expect(quotaRows({ claude: { ...stale, week: null }, codex: null, omp: [{ agent: 'claude', q: current }] })).toHaveLength(2)
  })

  it.each([['native', 0, 29], ['omp', 80, 0]] as const)('does not match by weekly reset alone when %s usage is zero', (_, nativeUsed, ompUsed) => {
    const q: Quotas = { claude: { ...stale, week: week(nativeUsed) }, codex: null,
      omp: [{ agent: 'claude', q: { ...current, week: week(ompUsed) } }] }
    expect(quotaRows(q, [], now).map(r => r.q.week!.used)).toEqual([nativeUsed, ompUsed])
  })

  it('keeps anonymous machines apart from fingerprinted accounts, omp going to its explicit account only', () => {
    const keys = ['codex:machine-a', 'codex:aaaaaaaa', 'codex:bbbbbbbb']
    const q: Quotas = { claude: null, codex: stale,
      codexAccounts: keys.map((key, i) => ({ ...stale, key, machines: [{ key: String(i), label: 'Host' }] })),
      omp: [{ agent: 'codex', account: keys[1], q: current }] }
    const machines = keys.map((_, i) => ({ key: String(i), name: `Host ${i}`, quotas: machineQuotaRows(q, String(i), [], now), api: false }))
    expect(quotaRows(q, [], now)).toEqual([])
    expect(quotaBlocks(machines).map(b => b.machines)).toEqual([['Host 0'], ['Host 1'], ['Host 2']])
    expect(quotaCardRows([], machines).map(r => r.q)).toEqual([stale, current, stale])
    expect(tabQuotaRows([], machines[0]!.quotas).map(r => r.q)).toEqual([stale])
    expect(tabQuotaRows([], machines[1]!.quotas).map(r => r.q)).toEqual([current])
    expect(quotaCardRows([], machines.slice(2)).map(r => r.q)).toEqual([stale])
  })
})

describe('native accounts are not merged by their week alone', () => {
  const now = 1_800_000_000_000
  const DAY = 86400000
  const A = 'aaaaaaaaaaaaaaaa'
  const B = 'bbbbbbbbbbbbbbbb'
  const reading = (five: number, week: number, weekReset: number, fiveReset = now + 3600000, id: { account?: string, lastAccount?: string } = {}) => ({
    five: { used: five, resetsAt: fiveReset, minutes: 300 },
    week: { used: week, resetsAt: weekReset, minutes: 10080 },
    at: now - 60000,
    account: null,
    ...id,
  })
  const later = now + 7200000

  it.each([
    ['a known Codex account and a machine remembering another one', 'codex',
      reading(90, 70, now + 3 * DAY, now + 3600000, { account: A }),
      reading(5, 10, now + 3 * DAY + 60000, later, { lastAccount: B })],
    ['two unidentified Codex machines with different live 5-hour windows', 'codex',
      reading(90, 70, now + 3 * DAY),
      reading(5, 10, now + 3 * DAY + 4 * 60000, later)],
    ['two unused Codex weeks', 'codex',
      reading(30, 0, now + 7 * DAY),
      reading(60, 0, now + 7 * DAY, later)],
    ['a known Claude account and an anonymous unused one', 'claude',
      reading(40, 70, now + 3 * DAY, now + 3600000, { account: A }),
      reading(5, 0, now + 3 * DAY, later)],
  ] as const)('shows %s separately', (_, agent, first, second) => {
    vi.useFakeTimers({ now })
    try {
      const native = homeQuotaDisplay(mergeQuotas([first, second].map((q, i) => ({
        key: `host-${i}`, label: `Host ${i}`, claude: null, codex: null, [agent]: q,
      }))), [])
      const machines = [0, 1].map(i => ({ key: `host-${i}`, name: `Host ${i}`, quotas: machineQuotaRows(native, `host-${i}`, [], now), api: false }))
      const used = (rows: readonly QuotaRow[]) => rows.map(r => [r.agent, r.q.five!.used, r.q.week!.used])
      const expected = [first, second].map(q => [agent, q.five.used, q.week.used])
      expect(quotaBlocks(machines).map(b => [b.machines, used(b.rows)])).toEqual([
        [['Host 0'], [expected[0]]],
        [['Host 1'], [expected[1]]],
      ])
      expect(used(quotaCardRows(quotaRows(native, [], now, 'cards'), machines))).toEqual(expected)
    } finally { vi.useRealTimers() }
  })
})

describe('compact quota cards', () => {
  const native = { five: five(60), week: null, at: 20 }
  const reading = { five: null, week: { ...five(15), minutes: 10080 }, at: 30 }
  it('shows the Google allowance when Gemini CLI is hidden, but not when omp is hidden', () => {
    const month = { ...five(28), minutes: 43200 }
    const q: Quotas = { claude: null, codex: null, omp: [{ agent: 'gemini', q: { five: null, week: null, month, at: 30 } }] }
    expect(quotaRows(q, ['gemini'], 3000, 'cards').map(r => r.q.month)).toEqual([month])
    expect(quotaRows(q, ['omp'], 3000, 'cards')).toEqual([])
  })

  it('cards merge selected accounts in provider order and omit short-only readings', () => {
    const month = { ...five(22), minutes: 43200 }
    const q: Quotas = {
      claude: null, codex: reading,
      claudeAccounts: [
        { ...reading, key: 'claude:aaaa1111', machines: [{ key: '', label: 'Local' }, { key: 'b', label: 'Laptop' }] },
        { ...native, key: 'claude:bbbb2222', machines: [{ key: 'c', label: 'Desktop' }] },
      ],
      omp: [
        { agent: 'gemini', q: { five: null, week: null, month, at: 30 } },
        { agent: 'glm', q: { ...reading, month } },
        { agent: 'claude', account: 'claude:aaaa1111', q: { ...reading, at: 40 } },
      ],
    }
    const cards = (keys: string[], hidden: string[] = []) => quotaCardRows(quotaRows(q, hidden, 3000, 'cards'),
      keys.map(key => ({ quotas: machineQuotaRows(q, key, hidden) }))).map(r => [r.agent, r.q.at])
    const expected = [['claude', 40], ['codex', 30], ['glm', 30], ['gemini', 30]]
    expect(cards([''])).toEqual(expected)
    expect(cards(['', 'b', 'c'])).toEqual(expected)
    expect(cards(['c'])).toEqual(expected.slice(1))
    expect(cards([''], ['claude'])).toEqual(expected.slice(1))
    expect(cards([''], ['omp'])).toEqual([['claude', 30], ['codex', 30]])
    expect(quotaRows(q).map(r => r.agent)).toEqual(['codex', 'glm'])
  })
})

describe('reset time', () => {
  const now = new Date(2026, 8, 26, 20, 0).getTime() // samedi 20:00 (heure locale)
  const w = (at: Date | null) => ({ used: 10, resetsAt: at ? at.getTime() : null, minutes: 300 })
  it('within 24 h: the time alone, even the next day', () => {
    expect(resetText(w(new Date(2026, 8, 27, 0, 0)), now, 'fr')).toBe('00:00')
    expect(resetText(w(new Date(2026, 8, 26, 23, 20)), now, 'fr')).toBe('23:20')
  })
  it('beyond: with the day; past: null; unknown: empty', () => {
    expect(resetText(w(new Date(2026, 8, 28, 19, 0)), now, 'fr')).toMatch(/^lun\.? 19:00$/)
    expect(resetText(w(new Date(2026, 8, 26, 19, 0)), now, 'fr')).toBeNull()
    expect(resetText(w(null), now, 'fr')).toBe('')
  })
})

describe('Claude quotas not configured', () => {
  const q: Quotas = { claude: null, codex: null, claudeSetup: [{ key: '0a1b2c3d', state: 'missing', installable: true }] }
  it('suggested only on a listed machine that has Claude', () => {
    expect(claudeSuggestion(q, '0a1b2c3d', true)).toEqual({ key: '0a1b2c3d', state: 'missing', installable: true })
    expect(claudeSuggestion(q, '0a1b2c3d', false)).toBeNull()
    expect(claudeSuggestion(q, '', true)).toBeNull()
    expect(claudeSuggestion(null, '', true)).toBeNull()
    expect(claudeSuggestion(q, '0a1b2c3d', true, ['claude'])).toBeNull()
    expect(claudeSuggestion(q, '0a1b2c3d', true, ['codex'])).not.toBeNull()
  })

  it('regression: no suggestion once set up, waiting, or declined; an update for an old status line', () => {
    const of = (state: 'ok' | 'pending' | 'outdated' | 'missing', dismissed?: boolean): Quotas => ({ claude: null, codex: null, claudeSetup: [{ key: '', state, installable: true, ...(dismissed ? { dismissed } : {}) }] })
    expect(claudeSuggestion(of('ok'), '', true)).toBeNull()
    expect(claudeSuggestion(of('pending'), '', true)).toBeNull()
    expect(claudeSuggestion(of('missing', true), '', true)).toBeNull()
    expect(claudeSuggestion(of('outdated', true), '', true)).toBeNull()
    expect(claudeSuggestion(of('outdated'), '', true)?.state).toBe('outdated')
    // Settings still sees the state of a declined machine.
    expect(claudeSetupOf(of('missing', true), '')?.dismissed).toBe(true)
  })

  it('Settings lists the machines with Claude, or whose status line was found', () => {
    const qs: Quotas = { claude: null, codex: null, claudeSetup: [
      { key: '', state: 'ok', installable: true },
      { key: 'aa11', state: 'outdated', installable: true },
      { key: 'bb22', state: 'missing', installable: false },
      { key: 'cc33', state: 'missing', installable: true },
    ] }
    const rows = claudeSetupRows(qs, [
      { key: '', name: 'Server', online: true, kinds: ['claude', 'codex'] },
      { key: 'aa11', name: 'Codex box', online: true, kinds: ['codex'] },
      { key: 'bb22', name: 'Laptop', online: true, kinds: ['claude'] },
      { key: 'cc33', name: 'No Claude', online: true, kinds: ['codex'] },
      { key: 'dd44', name: 'Asleep', online: false, kinds: ['claude'] },
    ])
    expect(rows.map(r => [r.key, r.setup?.state ?? null])).toEqual([['', 'ok'], ['aa11', 'outdated'], ['bb22', 'missing'], ['dd44', null]])
    expect(claudeSetupRows(null, [{ key: '', name: 'Server', online: true, kinds: ['claude'] }])).toEqual([{ key: '', name: 'Server', online: true, setup: null }])
  })

  it.skipIf(!hasPython)('binds each reading to its account immediately after switching', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wherdr-switch-'))
    try {
      const env = { PATH: process.env.PATH, HOME: home }
      execFileSync('sh', ['-c', claudeInstallCommand], { env })
      const config = path.join(home, '.claude.json')
      const write = (account: string, used: number) => {
        fs.writeFileSync(config, JSON.stringify({ oauthAccount: { accountUuid: account } }))
        execFileSync('sh', [path.join(home, '.claude/wherdr-statusline.sh')], {
          env, input: JSON.stringify({ rate_limits: { five_hour: { used_percentage: used } } }),
        })
      }
      write('test-account-a', 98)
      const original = (await readClaude(localFs, home)).q!
      write('test-account-b', 11)
      const switched = (await readClaude(localFs, home)).q!
      expect(switched.account).not.toBe(original.account)
      // A stale compatibility sidecar cannot relabel an atomic reading.
      fs.writeFileSync(path.join(home, '.cache/herdr-web/claude-account'), original.account!)
      expect((await readClaude(localFs, home)).q!.account).toBe(switched.account)
      const out = mergeQuotas([
        { key: 'server', label: 'Server', claude: switched, codex: null },
        { key: 'laptop', label: 'Laptop', claude: original, codex: null },
        { key: 'desktop', label: 'Desktop', claude: { ...original, at: original.at - 1000 }, codex: null },
      ])
      expect(machineQuotaRows(out, 'server')[0]!.q.five!.used).toBe(11)
      expect(machineQuotaRows(out, 'laptop')[0]!.q.five!.used).toBe(98)
      expect(machineQuotaRows(out, 'desktop')[0]!.q.five!.used).toBe(98)
      fs.rmSync(config)
      execFileSync('sh', [path.join(home, '.claude/wherdr-statusline.sh')], {
        env, input: '{"rate_limits":{"five_hour":{"used_percentage":7}}}',
      })
      expect((await readClaude(localFs, home)).q!.account).toBeNull()
    } finally { fs.rmSync(home, { recursive: true, force: true }) }
  })

  it.skipIf(!hasPython)('the command to copy is self-contained: status line written and wired', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wherdr-'))
    try {
      const env = { PATH: process.env.PATH, HOME: home }
      execFileSync('sh', ['-c', claudeInstallCommand], { env, stdio: 'pipe' })
      const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude/settings.json'), 'utf8'))
      expect(settings.statusLine.command).toContain('wherdr-statusline.sh')
      // It keeps the quotas and lets a chained status line through.
      const out = execFileSync('sh', [path.join(home, '.claude/wherdr-statusline.sh'), 'cat'], { env, input: '{"rate_limits":{}}' }).toString()
      expect(out).toBe('{"rate_limits":{}}')
      expect(JSON.parse(fs.readFileSync(path.join(home, '.cache/herdr-web/claude-status.json'), 'utf8'))).toMatchObject({ rate_limits: {}, _wherdr: { account: null } })
      // Run again: nothing changes in settings.json.
      execFileSync('sh', ['-c', claudeInstallCommand], { env, stdio: 'pipe' })
      expect(JSON.parse(fs.readFileSync(path.join(home, '.claude/settings.json'), 'utf8'))).toEqual(settings)
    } finally { fs.rmSync(home, { recursive: true, force: true }) }
  })
})

describe('different Codex accounts', () => {
  it('Codex under each machine, no longer at the top', () => {
    const w = (used: number) => ({ used, resetsAt: null, minutes: 300 })
    const q: Quotas = {
      claude: { five: w(5), week: null, at: 1 },
      codex: { five: w(40), week: null, at: 2 },
      codexAccounts: [
        { five: w(40), week: null, at: 2, machines: [{ key: '', label: 'host-a' }] },
        { five: w(70), week: null, at: 1, machines: [{ key: '0a1b2c3d', label: 'Laptop' }] },
      ],
    }
    expect(quotaRows(q).map(r => r.key)).toEqual(['claude'])
    expect(machineQuotaRows(q, '0a1b2c3d').map(r => [r.key, r.q.five!.used])).toEqual([['codex:0a1b2c3d', 70]])
    expect(machineQuotaRows(q, '', ['codex'])).toEqual([])
  })
})

describe('omp quotas', () => {
  const w = (used: number) => ({ used, resetsAt: null, minutes: 300 })
  const r = (used: number, at: number) => ({ five: w(used), week: w(used), at })
  const seen = (rows: ReturnType<typeof quotaRows>) => rows.map(x => [x.agent, x.q.five?.used ?? null, x.q.week?.used, Boolean(x.omp)])

  it('a matched account takes the native top row when strictly newer; Codex by its week only', () => {
    const q = (at: number): Quotas => ({
      claude: r(10, 5), codex: r(20, 5),
      accounts: [{ key: 'claude:aaaa1111', program: 'claude', machines: [''] }, { key: 'codex:bbbb2222', program: 'codex', machines: [''] }],
      omp: [{ agent: 'claude', account: 'claude:aaaa1111', q: r(30, at) }, { agent: 'codex', account: 'codex:bbbb2222', q: { ...r(40, at), five: null } }],
    })
    expect(seen(quotaRows(q(6)))).toEqual([['claude', 30, 30, true], ['codex', null, 40, true]])
    expect(seen(quotaRows(q(5)))).toEqual([['claude', 10, 10, false], ['codex', 20, 20, false]])
    expect(seen(quotaRows(q(6), ['claude']))).toEqual([['codex', null, 40, true]])
    expect(seen(quotaRows(q(6), ['omp']))).toEqual(seen(quotaRows(q(5))))
  })

  const now = 1_800_000_000_000
  const reset = now + 60_000
  const at = now - 10 * 60_000
  it.each([
    ['an active limit', { five: null, week: null, at, limited: { resetsAt: reset } }],
    ['a full 5-hour window', { five: { used: 100, resetsAt: reset, minutes: 300 }, week: w(20), at }],
    ['a partly used 5-hour window', { five: { ...w(25), resetsAt: reset }, week: w(20), at }],
  ] as const)('a newer week-only Codex reading does not hide %s before reset', (_, native) => {
    const week = { five: null, week: { ...w(40), minutes: 10080 }, at: now }
    const q: Quotas = {
      claude: null, codex: native,
      accounts: [{ key: 'codex:bbbb2222', program: 'codex', machines: [''] }],
      omp: [{ agent: 'codex', account: 'codex:bbbb2222', q: week }],
    }
    const split: Quotas = { ...q, codexAccounts: [{ ...native, key: 'codex:bbbb2222', machines: [{ key: '', label: 'host-a' }] }] }
    for (const rows of [(t: number) => quotaRows(q, [], t), (t: number) => machineQuotaRows(split, '', [], t)]) {
      const [before] = rows(reset - 1)
      expect([before!.q, Boolean(before!.omp)]).toEqual([native, false])
      if ('limited' in native) expect(quotaCardRows([before!], [])).toEqual([before])
      const [after] = rows(reset)
      expect([after!.q, after!.omp]).toEqual([week, true])
    }
  })

  it('a matched account goes under its machines; unverified ones and GLM get their own top rows', () => {
    const q: Quotas = {
      claude: r(10, 5), codex: null,
      claudeAccounts: [
        { ...r(10, 5), key: 'claude:aaaa1111', machines: [{ key: '', label: 'host-a' }] },
        { ...r(15, 5), key: 'claude:cccc3333', machines: [{ key: 'b', label: 'host-b' }] },
      ],
      omp: [{ agent: 'claude', account: 'claude:aaaa1111', q: r(30, 6) }, { agent: 'claude', q: r(50, 6) }, { agent: 'glm', q: r(60, 6) }],
    }
    expect(seen(quotaRows(q))).toEqual([['claude', 50, 50, true], ['glm', 60, 60, true]])
    expect(seen(machineQuotaRows(q, ''))).toEqual([['claude', 30, 30, true]])
    expect(seen(machineQuotaRows(q, 'b'))).toEqual([['claude', 15, 15, false]])
    expect(tabQuotaRows(quotaRows(q), machineQuotaRows(q, '')).map(x => x.agent)).toEqual(['claude', 'claude', 'glm'])
  })
})
