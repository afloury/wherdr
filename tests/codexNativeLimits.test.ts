import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { CODEX_LIMITS_SCRIPT, decodeCodexLimits, mayRefresh, noteAsked, REFRESH_EVERY_MS } from '../server/utils/codexLimitsRead'
import { lastCodexLimits } from '../server/utils/quotas'
import { codexTranscript } from './codexTranscript'

const home = '/home/user/.codex'
const at = Date.UTC(2026, 11, 2, 12)
const read = (o: Parameters<typeof codexTranscript>[0] extends infer T ? Partial<T> : never = {}) =>
  decodeCodexLimits(codexTranscript({ codexHome: home, before: { id: 'workspace-a' }, ...o }), at, home)

describe('the Codex limits script', () => {
  it('sends no token refresh, login, logout, turn or credential file access', () => {
    expect(CODEX_LIMITS_SCRIPT).toContain('"experimentalApi":true')
    expect(CODEX_LIMITS_SCRIPT).not.toMatch(/refreshToken|login|logout|thread\/|turn\/|auth\.json/)
  })

  // A `codex` that answers each request id with the matching line of a
  // transcript, compact like the real one, and logs what it was asked. Nothing
  // real is reachable: the search path holds system folders and the fake's own
  // folder only.
  function run(transcript: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-script-'))
    try {
      const bin = path.join(dir, '.local/bin')
      fs.mkdirSync(bin, { recursive: true })
      transcript.split('\n').forEach((l, i) => fs.writeFileSync(path.join(dir, `line${i}`), `${l}\n`))
      fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh
while IFS= read -r l; do
  echo "$l" >> "${dir}/asked"
  case "$l" in
    *'"id":1,'*) cat "${dir}/line0" ;;
    *'"id":2,'*) cat "${dir}/line1" ;;
    *'"id":3,'*) cat "${dir}/line2" "${dir}/line3" ;;
    *'"id":4,'*) cat "${dir}/line4" ;;
  esac
done
`, { mode: 0o755 })
      const r = spawnSync('sh', ['-s'], { input: CODEX_LIMITS_SCRIPT, env: { HOME: dir, TMPDIR: dir, PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 20_000 })
      const asked = fs.readFileSync(path.join(dir, 'asked'), 'utf8').trim().split('\n')
        .map(l => (JSON.parse(l) as { method: string }).method)
      return { status: r.status, out: r.stdout, asked, left: fs.readdirSync(dir).filter(n => n.startsWith('tmp')) }
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  }

  it('asks the account, the limits, then the account again, in turn, and prints what decodeCodexLimits needs', () => {
    // Lines: initialize, first account/read, a notice of the same owner, limits, last account/read.
    const t = codexTranscript({ codexHome: home, before: { id: 'workspace-a' } }).split('\n')
    const notice = JSON.stringify({ method: 'account/updated', params: { authMode: 'chatgpt', planType: 'plus', reason: 'workspaceRoutingReady' } })
    const r = run([t[0], t[1], t[2], notice, t[3]].join('\n'))
    expect(r.status).toBe(0)
    expect(r.asked).toEqual(['initialize', 'initialized', 'account/read', 'account/rateLimits/read', 'account/read'])
    expect(decodeCodexLimits(r.out, at, home)).toMatchObject({ outcome: 'ok', accountId: 'workspace-a' })
    expect(r.left).toEqual([])
  })
})

describe('decodeCodexLimits', () => {
  it('turns the limits of the one signed-in workspace into a conversation line', () => {
    const r = read()
    expect(r).toMatchObject({ outcome: 'ok', accountId: 'workspace-a' })
    expect(lastCodexLimits((r as { line: string }).line)).toMatchObject({ rl: { primary: { used_percent: 3, window_minutes: 300 } }, at })
  })

  it('accepts the profile folder with a trailing slash, and the notices of the same owner', () => {
    expect(decodeCodexLimits(codexTranscript({ codexHome: `${home}/`, before: { id: 'a' }, updates: [
      { at: 'start', reason: null }, { at: 'between', reason: 'workspaceRoutingReady' },
    ] }), at, home).outcome).toBe('ok')
  })

  it.each([
    ['another profile folder', { codexHome: '/home/user/other/.codex' }],
    ['a sub-folder of the profile folder', { codexHome: `${home}/sub` }],
    ['signed out', { before: { type: null, id: null } }],
    ['an API key', { before: { type: 'apiKey', id: 'workspace-a' } }],
    ['no routing', { before: { id: null } }],
    ['a limits reply of no account', { quota: null }],
    ['a limits reply of another account', { quota: 'workspace-b' }],
    ['another workspace after the read', { after: { id: 'workspace-b' } }],
    ['a sign-out after the read', { after: { type: null, id: null } }],
    ['another user in the same workspace', { before: { id: 'workspace-a', user: 'user-a' }, after: { id: 'workspace-a', user: 'user-b' } }],
    ['a user that appears', { after: { id: 'workspace-a', user: 'user-b' } }],
    ['a notice between the reads', { updates: [{ at: 'between', reason: null }] }],
    ['a notice of an unknown reason', { updates: [{ at: 'between', reason: 'unknown' }] }],
    ['a notice after the reads', { updates: [{ at: 'end', reason: null }] }],
    ['an identifier too long to be one', { before: { id: 'x'.repeat(201) } }],
  ] as const)('is unbound with %s', (_label, o) => {
    expect(read(o as never)).toEqual({ outcome: 'unbound' })
  })

  it.each([
    ['no answer at all', ''],
    ['no last read', codexTranscript({ codexHome: home }).split('\n').slice(0, 3).join('\n')],
    ['an error for the limits', codexTranscript({ codexHome: home }).replace('"result":{"accountId"', '"error":{"code":-1,"message":"x"},"x":{"accountId"')],
    ['text that is no JSON', 'oops\n{"id":'],
  ])('fails with %s', (_label, out) => {
    expect(decodeCodexLimits(out, at, home)).toEqual({ outcome: 'failed' })
  })

  it.each([
    ['a percentage that is no number', { used: null }],
    ['a percentage over 100', { used: 101 }],
    ['a negative percentage', { used: -1 }],
  ] as const)('fails with %s in the limits of the right workspace', (_label, o) => {
    expect(read(o)).toEqual({ outcome: 'failed' })
  })

  it.each([
    ['signed out, the limits request failed', { before: { type: null, id: null }, limitsError: true }],
    ['signed out after the read, the limits request failed', { after: { type: null, id: null }, limitsError: true }],
    ['another workspace after the read, the limits request failed', { after: { id: 'workspace-b' }, limitsError: true }],
    ['a notice, the limits request failed', { updates: [{ at: 'between', reason: null }], limitsError: true }],
    ['another profile folder, the limits request failed', { codexHome: '/home/user/other/.codex', limitsError: true }],
  ] as const)('is unbound, not failed, with %s', (_label, o) => {
    expect(read(o as never)).toEqual({ outcome: 'unbound' })
  })

  it('is unbound when the first reads disagree and the last answer is missing', () => {
    const t = codexTranscript({ codexHome: home, before: { type: null, id: null } }).split('\n').slice(0, 3).join('\n')
    expect(decodeCodexLimits(t, at, home)).toEqual({ outcome: 'unbound' })
  })

  it('only fails with an error and no evidence against the account', () => {
    expect(read({ limitsError: true })).toEqual({ outcome: 'failed' })
  })

  it('answers each request once: a later reply with the same id changes nothing', () => {
    const t = codexTranscript({ codexHome: home, before: { id: 'workspace-a' } })
    const forged = codexTranscript({ codexHome: home, before: { id: 'workspace-b' } }).split('\n')[2]!
    expect(decodeCodexLimits(`${t}\n${forged}`, at, home)).toMatchObject({ outcome: 'ok', accountId: 'workspace-a' })
  })
})

describe('the refresh throttle', () => {
  it('asks a key once per window, and an account named by a read counts as asked', () => {
    const t = Date.UTC(2026, 11, 3)
    expect(mayRefresh('machine:one', t)).toBe(true)
    expect(mayRefresh('machine:one', t + REFRESH_EVERY_MS - 1)).toBe(false)
    expect(mayRefresh('machine:one', t + REFRESH_EVERY_MS)).toBe(true)
    noteAsked('account-one', t)
    expect(mayRefresh('account-one', t + 1)).toBe(false)
  })
})
