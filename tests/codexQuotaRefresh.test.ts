import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { coreRouteAllowed } from '../shared/coreRoutes'
import { coreState } from '../shared/coreState'
import { localFs } from '../server/utils/fsx'
import type { ExecResult, ShellExec } from '../server/utils/fsx'
import { forgetQuotas, readQuotas } from '../server/utils/quotas'
import type { QuotaMachine } from '../server/utils/quotas'
import { codexTranscript } from './codexTranscript'
import type { TranscriptOptions } from './codexTranscript'

const fixture = vi.hoisted(() => ({ machines: [] as QuotaMachine[], local: false, reads: 0, spawn: vi.fn() }))
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(), spawn: fixture.spawn,
}))
vi.mock('../server/utils/env', async (original) => ({
  ...await original<typeof import('../server/utils/env')>(), get HOME() { return home },
}))
vi.mock('../server/utils/coreQuotaMachines', async (original) => {
  const { coreQuotaMachines } = await original<typeof import('../server/utils/coreQuotaMachines')>()
  return {
    coreQuotaMachines: async (deps: Parameters<typeof coreQuotaMachines>[0]) => {
      fixture.reads++
      return fixture.local ? coreQuotaMachines(deps) : fixture.machines
    },
    coreQuotaMachineKeys: (deps: Parameters<typeof coreQuotaMachines>[0]) =>
      (fixture.local ? deps.machines() : fixture.machines).map(m => m.key),
  }
})
vi.mock('../server/utils/coreAdminDeps', () => ({
  coreAdminDeps: () => ({ machines: () => coreState([], [], {}, 'Local').machines }),
}))

const now = Date.UTC(2026, 11, 2, 12)
const hour = 3600_000
const observed = now - 2 * hour
const exec = vi.fn<ShellExec>()
const hex = (name: string) => Buffer.from(name).toString('hex')
let home: string
let machine: string
let account: string
let n = 0

function rollout({ id = account as string | null, used = 77, reset = now - hour,
  limited = false, empty = false, desktop = false, at = observed, name = 'original' } = {}) {
  const timestamp = new Date(at).toISOString()
  const dir = path.join(home, '.codex/sessions/2026/12/02')
  fs.mkdirSync(dir, { recursive: true })
  const lines = [JSON.stringify({
    type: 'session_meta', timestamp, payload: id ? { creator_account_id: id } : {},
  })]
  if (desktop) lines.push(JSON.stringify({ timestamp, payload: { type: 'token_count', info: null, rate_limits: null } }))
  else if (!empty) lines.push(JSON.stringify({
    timestamp, payload: { rate_limits: {
      primary: { used_percent: used, resets_at: reset / 1000, window_minutes: 300 },
      rate_limit_reached_type: limited ? 'rate_limit_reached' : null,
    } },
  }))
  fs.writeFileSync(path.join(dir, `rollout-${name}.jsonl`), lines.join('\n'))
}

// The app-server's answer for the signed-in workspace (`account`), as the
// script prints it. `o` overrides any part of it.
function reply(o: Partial<TranscriptOptions> = {}): ExecResult {
  return { code: 0, stdout: Buffer.from(codexTranscript({
    codexHome: path.join(home, '.codex'), before: { id: account }, resetsAt: (now + hour) / 1000, ...o,
  })) }
}

async function refreshBody(body: unknown) {
  const route = (await import('../server/api/quotas/refresh.post')).default as unknown as
    (event: undefined, body: unknown) => Promise<unknown>
  return route(undefined, body)
}

function refresh(key = machine) {
  return refreshBody({ machine: key })
}

function pendingRead() {
  let answer!: (value: ExecResult) => void
  let started!: () => void
  const startedRead = new Promise<void>(resolve => { started = resolve })
  exec.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; started() }))
  return { startedRead, finish: () => answer(reply()) }
}

beforeEach(() => {
  vi.stubGlobal('defineApi', (handler: unknown) => handler)
  vi.stubGlobal('readQuotas', readQuotas)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-refresh-'))
  machine = hex(`fixture-machine-${++n}`)
  fixture.reads = 0
  account = `synthetic-account-${n}`
  exec.mockReset().mockResolvedValue(reply())
  fixture.machines = [{ key: machine, label: 'Fixture', home, local: false, status: 'online', fs: localFs, exec }]
})

afterEach(() => {
  fixture.machines = []
  fixture.local = false
  fixture.spawn.mockReset()
  forgetQuotas()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  fs.rmSync(home, { recursive: true, force: true })
})

it('refreshes the local machine using its empty inventory key', async () => {
  fixture.local = true
  rollout()
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  })
  child.stdin.resume()
  child.stdin.once('finish', () => {
    child.stdout.end(reply().stdout)
    child.emit('close', 0)
  })
  fixture.spawn.mockReturnValueOnce(child)

  const result = { outcome: 'refreshed', observation: {
    at: now, five: { used: 3, resetsAt: now + hour, minutes: 300 }, week: null,
  } }
  expect(await refresh('')).toEqual(result)
  const get = (await import('../server/api/quotas.get')).default
  expect(await get(undefined as never)).toMatchObject({
    codex: result.observation, accounts: [{ program: 'codex', machines: [''] }],
  })
  expect(fixture.spawn).toHaveBeenCalledTimes(1)
})

it.each([undefined, null, {}, { machine: null }, { machine: 0 }])(
  'rejects a missing or non-string machine key in %j', async (body) => {
    await expect(refreshBody(body)).rejects.toMatchObject({ code: 'bad_machine' })
    expect(exec).not.toHaveBeenCalled()
    expect(fixture.spawn).not.toHaveBeenCalled()
  },
)

it.each(['not-hex', 'ab'.repeat(256), hex('unknown-machine')])(
  'refuses the machine key %s before any read or cache entry', async (key) => {
    rollout()
    await expect(refresh(key)).rejects.toMatchObject({ code: 'bad_machine' })
    expect(fixture.reads).toBe(0)
    expect(exec).not.toHaveBeenCalled()
  },
)

it('does not replay a refusal once the machine is known', async () => {
  rollout()
  await expect(refresh(hex('added-machine'))).rejects.toMatchObject({ code: 'bad_machine' })
  fixture.machines[0]!.key = hex('added-machine')
  expect(await refresh(hex('added-machine'))).toMatchObject({ outcome: 'refreshed' })
})

it.each([
  ['stale percentage', { reset: now + hour }],
  ['expired limit', { used: 100, limited: true }],
  ['expired percentage window', { at: now - 30 * 60_000 }],
  ['missing quota with an identified rollout', { empty: true }],
] as const)('refreshes a %s through the registered route', async (_label, input) => {
  rollout(input)
  expect(coreRouteAllowed('/api/quotas/refresh', 'POST')).toBe(true)
  const get = (await import('../server/api/quotas.get')).default
  await get(undefined as never) // prime the 30-second response cache
  expect(exec).not.toHaveBeenCalled()

  const result = { outcome: 'refreshed', observation: {
    at: now, five: { used: 3, resetsAt: now + hour, minutes: 300 }, week: null,
  } }
  expect(await refresh()).toEqual(result)
  expect((await get(undefined as never)).codex).toEqual(result.observation)
  expect(exec).toHaveBeenCalledTimes(1)
  expect(exec.mock.calls[0]?.[2]?.input?.toString()).toContain(
    '"method":"account/rateLimits/read","id":3,"params":{"excludeResetCreditDetails":true}',
  )
  vi.setSystemTime(now + 30_000)
  expect(await refresh()).toEqual({ outcome: 'current' })
  expect(exec).toHaveBeenCalledTimes(1)
})

it('replays the last answer within 30 seconds without reading the machine again', async () => {
  rollout()
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  const scans = vi.spyOn(localFs, 'statMany')
  try {
    vi.setSystemTime(now + 30_000 - 1)
    expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
    expect(scans).not.toHaveBeenCalled()
    vi.setSystemTime(now + 30_000)
    expect(await refresh()).toEqual({ outcome: 'current' })
    expect(scans).toHaveBeenCalled()
    expect(exec).toHaveBeenCalledTimes(1)
  } finally {
    scans.mockRestore()
  }
})

it('keeps the account binding when a rollout vanishes before its stat', async () => {
  rollout()
  rollout({ name: 'vanished' })
  const vanished = path.join(home, '.codex/sessions/2026/12/02/rollout-vanished.jsonl')
  const statMany = localFs.statMany
  const scans = vi.spyOn(localFs, 'statMany').mockImplementation(async (ps) => {
    fs.rmSync(vanished, { force: true })
    return statMany(ps)
  })
  try {
    expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  } finally {
    scans.mockRestore()
  }
})

it('preserves the old event time after a failed read and throttles retries for the account', async () => {
  rollout()
  exec.mockResolvedValueOnce({ code: 1, stdout: Buffer.alloc(0) })
  expect(await refresh()).toEqual({ outcome: 'failed' })
  expect((await readQuotas()).codex).toMatchObject({ at: observed, five: { used: 77 } })
  // An explicit answer is replayed for 30 seconds, so ask just before that.
  vi.setSystemTime(now + 15 * 60_000 - 30_000)
  expect(await refresh()).toEqual({ outcome: 'throttled' })
  expect(exec).toHaveBeenCalledTimes(1)
  vi.setSystemTime(now + 15 * 60_000)
  expect(await refresh()).toMatchObject({ outcome: 'refreshed', observation: { at: Date.now() } })
  expect(exec).toHaveBeenCalledTimes(2)
})

it('shares the passive refresh throttle with explicit requests on another machine', async () => {
  rollout({ reset: now + hour, used: 100, limited: true })
  const pending = pendingRead()
  expect((await readQuotas()).codex).toMatchObject({ at: observed, limited: { resetsAt: now + hour } })
  await pending.startedRead
  const second = hex('second-machine')
  fixture.machines.push({ key: second, label: 'Second', home, local: false, status: 'online', fs: localFs, exec })
  expect(await refresh(second)).toEqual({ outcome: 'throttled' })
  pending.finish()
  await vi.waitFor(async () => expect((await readQuotas()).codex).toMatchObject({ five: { used: 3 } }))
  expect(exec).toHaveBeenCalledTimes(1)
})

it('returns failure at the explicit deadline and ignores a late provider reply', async () => {
  vi.useRealTimers()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(now)
  rollout()
  const pending = pendingRead()
  const request = refresh()
  await pending.startedRead
  await vi.advanceTimersByTimeAsync(60_000)
  expect(await request).toEqual({ outcome: 'failed' })
  pending.finish()
  expect(await refresh()).toEqual({ outcome: 'throttled' })
  expect((await readQuotas()).codex).toMatchObject({ at: observed, five: { used: 77 } })
})

it('discards a reply when a different workspace starts a rollout while the RPC is in flight', async () => {
  rollout()
  const pending = pendingRead()
  expect((await readQuotas()).codex?.at).toBe(observed) // cache the old workspace
  const request = refresh()
  await pending.startedRead
  rollout({ id: 'switched-workspace', at: now, empty: true, name: 'new' })
  pending.finish()
  expect(await request).toEqual({ outcome: 'unbound' })
  expect((await readQuotas()).codex).toBeNull()
})

it('coalesces concurrent explicit requests for the same machine and account', async () => {
  rollout()
  const read = vi.spyOn(localFs, 'read')
  try {
    const pending = pendingRead()
    const first = refresh()
    await pending.startedRead
    const second = refresh()
    pending.finish()
    const results = await Promise.all([first, second])
    expect(results[0]).toMatchObject({ outcome: 'refreshed' })
    expect(results[1]).toEqual(results[0])
    expect(exec).toHaveBeenCalledTimes(1)
    // The second request joins the first without scanning the machine:
    // one head and one tail read of the rollout, then the post-reply check.
    expect(read).toHaveBeenCalledTimes(4)
  } finally {
    read.mockRestore()
  }
})

it.each([
  ['a quota of another workspace', { quota: 'some-other-workspace' }],
  ['no workspace in the limits reply', { quota: null }],
  ['no workspace routing before the read', { before: { id: null } }],
  ['a workspace that changes during the read', { after: { id: 'switched-workspace' } }],
  ['a login that changes during the read, in the same workspace', { before: { id: 'same', user: 'user-a' }, after: { id: 'same', user: 'user-b' }, quota: 'same' }],
  ['a user that disappears during the read', { before: { id: 'same', user: 'user-a' }, after: { id: 'same' }, quota: 'same' }],
  ['a limits reply of the new workspace between two reads of the old one', { before: { id: 'workspace-a' }, quota: 'workspace-b', after: { id: 'workspace-a' } }],
  ['a limits reply of the old workspace between a switch', { before: { id: 'workspace-a' }, quota: 'workspace-a', after: { id: 'workspace-b' } }],
  ['signed out', { before: { type: null, id: null } }],
  ['an API key', { before: { type: 'apiKey', id: null } }],
  ['a sign-out during the read', { after: { type: null, id: null } }],
  ['an account update during the read', { updates: [{ at: 'between', reason: null }] }],
  ['an account update after the last read', { updates: [{ at: 'end', reason: 'unknown' }] }],
  ['another profile folder', { codexHome: '/home/other-profile/.codex' }],
] as const)('does not publish a reply with %s', async (_label, input) => {
  rollout()
  exec.mockResolvedValueOnce(reply(input as Partial<TranscriptOptions>))
  expect(await refresh()).toEqual({ outcome: 'unbound' })
  expect((await readQuotas()).codex).toMatchObject({ at: observed, five: { used: 77 } })
})

it.each([
  ['an account update before the first read', [{ at: 'start', reason: null }]],
  ['the routing discovery of the same owner', [{ at: 'between', reason: 'workspaceRoutingReady' }]],
] as const)('publishes a reply that carries %s', async (_label, updates) => {
  rollout()
  exec.mockResolvedValueOnce(reply({ updates: [...updates] }))
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
})

const observation = { at: now, five: { used: 3, resetsAt: now + hour, minutes: 300 }, week: null }

it('refreshes when the newest rollout is a Desktop one with no account and null limits', async () => {
  rollout() // older CLI rollout of the workspace, with a valid but old reading
  rollout({ id: null, desktop: true, at: now - 60_000, name: 'desktop' })
  expect((await readQuotas()).codex).toBeNull() // passive: the newest conversation has no identity
  expect(await refresh()).toEqual({ outcome: 'refreshed', observation })
  expect((await readQuotas()).codex).toMatchObject({ five: { used: 3 } })
  expect(exec).toHaveBeenCalledTimes(1)
})

it('refreshes a machine with no Codex history at all', async () => {
  expect(await refresh()).toEqual({ outcome: 'refreshed', observation })
  expect((await readQuotas()).codex).toMatchObject({ five: { used: 3 } })
})

it('never shows an older rollout quota for the account the app-server reports', async () => {
  rollout({ used: 77 }) // an older conversation of another workspace
  exec.mockResolvedValueOnce(reply({ before: { id: 'workspace-b' } }))
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  expect((await readQuotas()).codex).toMatchObject({ five: { used: 3 } })
})

it('does not publish a reply for a machine whose home changed during the read', async () => {
  const pending = pendingRead()
  const request = refresh()
  await pending.startedRead
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-refresh-'))
  try {
    fixture.machines[0]!.home = other
    pending.finish()
    expect(await request).toEqual({ outcome: 'unbound' })
    expect((await readQuotas()).codex).toBeNull()
  } finally {
    fs.rmSync(other, { recursive: true, force: true })
  }
})

it('does not let a reading of another account dated after the observation stand beside it', async () => {
  // A machine clock ahead of this server's: the conversation of the other
  // workspace looks newer than the answer received just now.
  rollout({ used: 77, reset: now + 3 * hour, at: now + 10 * 60_000 })
  exec.mockResolvedValueOnce(reply({ before: { id: 'workspace-b' } }))
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  expect((await readQuotas()).codex).toMatchObject({ five: { used: 3 } })
})

describe('a native observation after a refresh', () => {
  beforeEach(async () => {
    rollout({ id: null, desktop: true, at: now - 60_000, name: 'desktop' })
    expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
    vi.setSystemTime(now + 60_000)
  })
  const shown = async () => (await readQuotas(true)).codex

  it('survives the growth of the Desktop conversation it was read beside', async () => {
    fs.appendFileSync(path.join(home, '.codex/sessions/2026/12/02/rollout-desktop.jsonl'), '\n{}')
    expect(await shown()).toMatchObject({ five: { used: 3 } })
  })

  it('is not attributed to a conversation of an unknown account that starts later', async () => {
    rollout({ id: null, desktop: true, at: now + 30_000, name: 'later' })
    expect(await shown()).toBeNull()
  })

  it('is not attributed to a conversation of another account that starts later', async () => {
    rollout({ id: 'later-workspace', used: 21, at: now + 30_000, name: 'later' })
    expect(await shown()).toMatchObject({ five: { used: 21 } })
  })

  it('gives way to a fresher reading of the same account', async () => {
    rollout({ used: 50, reset: now + 2 * hour, at: now + 30_000, name: 'same' })
    expect(await shown()).toMatchObject({ five: { used: 50 } })
  })

  it('is dropped when a later read finds the machine signed in elsewhere', async () => {
    vi.setSystemTime(now + 61 * 60_000) // its window has ended: asked again
    exec.mockResolvedValueOnce(reply({ after: { id: 'switched-workspace' } }))
    expect(await refresh()).toEqual({ outcome: 'unbound' })
    expect(await shown()).toBeNull()
  })

  it('is asked again only after the throttle, and for the machine until its account is known', async () => {
    rollout({ id: null, desktop: true, at: now + 30_000, name: 'later' })
    expect(await shown()).toBeNull()
    // An explicit answer is replayed for 30 seconds: ask just before the end.
    vi.setSystemTime(now + 15 * 60_000 - 30_000)
    expect(await refresh()).toEqual({ outcome: 'throttled' })
    vi.setSystemTime(now + 15 * 60_000)
    expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
    expect(exec).toHaveBeenCalledTimes(2)
  })
})

it('throttles an unidentified machine after a failed read', async () => {
  rollout({ id: null, desktop: true, name: 'desktop' })
  exec.mockResolvedValueOnce({ code: 1, stdout: Buffer.alloc(0) })
  expect(await refresh()).toEqual({ outcome: 'failed' })
  vi.setSystemTime(now + 15 * 60_000 - 30_000)
  expect(await refresh()).toEqual({ outcome: 'throttled' })
  expect(exec).toHaveBeenCalledTimes(1)
})

it('asks the account once for machines of the same Codex folder', async () => {
  rollout({ id: null, desktop: true, name: 'desktop' })
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  // The second machine is not asked at all once a conversation names the
  // account the first read has just found.
  const second = hex('second-machine')
  fixture.machines.push({ key: second, label: 'Second', home, local: false, status: 'online', fs: localFs, exec })
  rollout({ empty: true, at: now, name: 'named' })
  expect(await refresh(second)).toEqual({ outcome: 'throttled' })
  expect(exec).toHaveBeenCalledTimes(1)
})

it('re-reads a stale native "limit reached" in the background, once per window', async () => {
  exec.mockResolvedValueOnce(reply({ used: 100, reached: 'rate_limit_reached', resetsAt: (now + 10 * hour) / 1000 }))
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  expect((await readQuotas(true)).codex).toMatchObject({ limited: { resetsAt: now + 10 * hour } })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  await settle()
  expect(exec).toHaveBeenCalledTimes(1) // fresh: nothing to ask
  vi.setSystemTime(now + 2 * hour)
  await readQuotas(true)
  await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(2))
  await readQuotas(true)
  await settle()
  expect(exec).toHaveBeenCalledTimes(2)
})

it('rejects the late completion of an older read, whatever the throttle key it ran under', async () => {
  // A background read for workspace A is held; the machine then reads as B
  // through an explicit refresh (no rollout names A any more: the machine key).
  rollout({ reset: now + hour, used: 100, limited: true })
  const pending = pendingRead()
  expect((await readQuotas()).codex).toMatchObject({ limited: { resetsAt: now + hour } })
  await pending.startedRead
  fs.rmSync(path.join(home, '.codex/sessions/2026/12/02/rollout-original.jsonl'))
  exec.mockResolvedValueOnce(reply({ before: { id: 'workspace-b' }, used: 23 }))
  expect(await refresh()).toMatchObject({ outcome: 'refreshed', observation: { five: { used: 23 } } })
  pending.finish() // A's answer, last
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
  expect((await readQuotas(true)).codex).toMatchObject({ five: { used: 23 } })
})

it('does not let an older unbound completion clear a newer observation', async () => {
  rollout({ reset: now + hour, used: 100, limited: true })
  let answer!: (value: ExecResult) => void
  const held = new Promise<void>(resolve => exec.mockImplementationOnce(() => new Promise((r) => { answer = r; resolve() })))
  void readQuotas()
  await held
  fs.rmSync(path.join(home, '.codex/sessions/2026/12/02/rollout-original.jsonl'))
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  answer(reply({ before: { type: null, id: null } })) // older, signed out
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
  expect((await readQuotas(true)).codex).toMatchObject({ five: { used: 3 } })
})

it('keeps a retired observation retired once the conflicting rollout leaves the scan', async () => {
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  rollout({ id: null, desktop: true, at: now + 30_000, name: 'later' })
  expect((await readQuotas(true)).codex).toBeNull()
  fs.rmSync(path.join(home, '.codex/sessions/2026/12/02/rollout-later.jsonl'))
  expect((await readQuotas(true)).codex).toBeNull()
  expect(exec).toHaveBeenCalledTimes(1)
})

it('retires an observation when its machine target changes', async () => {
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-refresh-'))
  try {
    fixture.machines[0]!.home = other
    expect((await readQuotas(true)).codex).toBeNull()
    fixture.machines[0]!.home = home
    expect((await readQuotas(true)).codex).toBeNull()
  } finally {
    fs.rmSync(other, { recursive: true, force: true })
  }
})

it('lets a confirmed sign-out win over a failed limits request', async () => {
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  expect((await readQuotas(true)).codex).toMatchObject({ five: { used: 3 } })
  vi.setSystemTime(now + 61 * 60_000)
  exec.mockResolvedValueOnce(reply({ before: { type: null, id: null }, limitsError: true }))
  expect(await refresh()).toEqual({ outcome: 'unbound' })
  expect((await readQuotas(true)).codex).toBeNull()
})

it('keeps the superseding account when the rollout scan fails, never the older rollout quota', async () => {
  rollout({ used: 77 })
  expect((await readQuotas()).codex).toMatchObject({ five: { used: 77 } }) // cached as the machine's last good read
  exec.mockResolvedValueOnce(reply({ before: { id: 'workspace-b' }, used: 23 }))
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  const scan = vi.spyOn(localFs, 'readdir').mockRejectedValue(Object.assign(new Error('synthetic'), { code: 'EIO' }))
  try {
    expect((await readQuotas(true)).codex).toMatchObject({ five: { used: 23 } })
  } finally {
    scan.mockRestore()
  }
})

it('shows nothing, not the older rollout quota, when a scan fails after an observation is dropped', async () => {
  rollout({ used: 77 })
  expect((await readQuotas()).codex).toMatchObject({ five: { used: 77 } })
  exec.mockResolvedValueOnce(reply({ before: { id: 'workspace-b' }, used: 23 }))
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  expect((await readQuotas(true)).codex).toMatchObject({ five: { used: 23 } }) // the scan keeps the older reading as last good
  vi.setSystemTime(now + 61 * 60_000)
  exec.mockResolvedValueOnce(reply({ before: { type: null, id: null } }))
  expect(await refresh()).toEqual({ outcome: 'unbound' })
  const scan = vi.spyOn(localFs, 'readdir').mockRejectedValue(Object.assign(new Error('synthetic'), { code: 'EIO' }))
  try {
    expect((await readQuotas(true)).codex).toBeNull()
  } finally {
    scan.mockRestore()
  }
})

it('does not let a read already in flight restore an observation a conflict retired', async () => {
  exec.mockResolvedValueOnce(reply({ used: 100, reached: 'rate_limit_reached', resetsAt: (now + 10 * hour) / 1000 }))
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  vi.setSystemTime(now + 2 * hour) // the observation is stale: a background read starts, held
  const pending = pendingRead()
  await readQuotas(true)
  await pending.startedRead
  rollout({ id: null, desktop: true, at: now + 2 * hour, name: 'later' })
  expect((await readQuotas(true)).codex).toBeNull() // retired
  fs.rmSync(path.join(home, '.codex/sessions/2026/12/02/rollout-later.jsonl'))
  pending.finish() // the answer of the older read, last
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
  expect((await readQuotas(true)).codex).toBeNull()
})

it('lets a confirmed sign-out win over a failed scan after the read', async () => {
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  vi.setSystemTime(now + 61 * 60_000)
  const scan = vi.spyOn(localFs, 'readdir')
  exec.mockImplementationOnce(async () => {
    scan.mockRejectedValue(Object.assign(new Error('synthetic'), { code: 'EIO' }))
    return reply({ before: { type: null, id: null }, limitsError: true })
  })
  try {
    expect(await refresh()).toEqual({ outcome: 'unbound' })
  } finally {
    scan.mockRestore()
  }
  expect((await readQuotas(true)).codex).toBeNull()
})

it('needs a successful scan after the read to publish', async () => {
  const scan = vi.spyOn(localFs, 'readdir')
  exec.mockImplementationOnce(async () => {
    scan.mockRejectedValue(Object.assign(new Error('synthetic'), { code: 'EIO' }))
    return reply()
  })
  try {
    expect(await refresh()).toEqual({ outcome: 'failed' })
  } finally {
    scan.mockRestore()
  }
  expect((await readQuotas(true)).codex).toBeNull()
})

it('never restores the older rollout quota once an explicit scan has retired the observation', async () => {
  rollout({ used: 77 })
  expect((await readQuotas()).codex).toMatchObject({ five: { used: 77 } })
  exec.mockResolvedValueOnce(reply({ before: { id: 'workspace-b' }, used: 23 }))
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  expect((await readQuotas(true)).codex).toMatchObject({ five: { used: 23 } })
  rollout({ id: null, desktop: true, at: now + 30_000, name: 'later' })
  vi.setSystemTime(now + 61 * 60_000)
  exec.mockResolvedValueOnce({ code: 1, stdout: Buffer.alloc(0) }) // the CLI fails
  expect(await refresh()).toEqual({ outcome: 'failed' }) // its pre-read scan retired the observation
  const scan = vi.spyOn(localFs, 'readdir').mockRejectedValue(Object.assign(new Error('synthetic'), { code: 'EIO' }))
  try {
    expect((await readQuotas(true)).codex).toBeNull()
  } finally {
    scan.mockRestore()
  }
})

describe('a target change found while the scan fails', () => {
  const eio = () => vi.spyOn(localFs, 'readdir').mockRejectedValue(Object.assign(new Error('synthetic'), { code: 'EIO' }))
  let other: string
  beforeEach(() => { other = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-refresh-')) })
  afterEach(() => { fs.rmSync(other, { recursive: true, force: true }) })

  it('retires the observation: the original home brings nothing back', async () => {
    expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
    fixture.machines[0]!.home = other
    const scan = eio()
    try {
      expect((await readQuotas(true)).codex).toBeNull()
    } finally {
      scan.mockRestore()
    }
    fixture.machines[0]!.home = home
    expect((await readQuotas(true)).codex).toBeNull()
  })

  it('discards a read already in flight when it ends', async () => {
    exec.mockResolvedValueOnce(reply({ used: 100, reached: 'rate_limit_reached', resetsAt: (now + 10 * hour) / 1000 }))
    expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
    vi.setSystemTime(now + 2 * hour) // stale: a background read starts, held
    const pending = pendingRead()
    await readQuotas(true)
    await pending.startedRead
    fixture.machines[0]!.home = other
    const scan = eio()
    try {
      expect((await readQuotas(true)).codex).toBeNull()
    } finally {
      scan.mockRestore()
    }
    fixture.machines[0]!.home = home
    pending.finish()
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
    expect((await readQuotas(true)).codex).toBeNull()
  })
})

it('keeps an observation to its own machine', async () => {
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-refresh-'))
  try {
    fixture.machines.push({ key: hex('other-machine'), label: 'Other', home: other, local: false, status: 'online', fs: localFs, exec })
    const read = await readQuotas(true)
    expect(read.codex).toMatchObject({ five: { used: 3 } })
    // Only the machine that was read has the observation; the other has no reading.
    expect(read.accounts?.flatMap(a => a.machines)).toEqual([machine])
  } finally {
    fs.rmSync(other, { recursive: true, force: true })
  }
})

it('starts no background read for a stale limit that no rollout identifies', async () => {
  rollout({ id: null, reset: now + hour, used: 100, limited: true })
  expect((await readQuotas()).codex).toMatchObject({ at: observed, limited: { resetsAt: now + hour } })
  await new Promise(resolve => setImmediate(resolve))
  expect(exec).not.toHaveBeenCalled()
})

it('does not turn malformed numeric quota into a zero-used observation', async () => {
  rollout({ empty: true })
  exec.mockResolvedValueOnce(reply({ used: null }))
  expect(await refresh()).toEqual({ outcome: 'failed' })
  expect((await readQuotas()).codex).toBeNull()
})

it('never reattributes a published observation to a newer workspace', async () => {
  rollout()
  expect(await refresh()).toMatchObject({ outcome: 'refreshed' })
  rollout({ id: 'later-workspace', used: 21, at: now - 1, name: 'new' })
  expect((await readQuotas(true)).codex).toMatchObject({ at: now - 1, five: { used: 21 } })
})
