import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { RESUME_ARGV, reportLine, withResume } from '../shared/pm/programResume'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
// A fake hc on PATH: it records that the terminal was kept.
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'osc7577-'))
fs.writeFileSync(path.join(bin, 'hc'), '#!/bin/sh\necho "$@" > "$(dirname "$0")/kept"\n', { mode: 0o755 })
afterAll(() => fs.rmSync(bin, { recursive: true, force: true }))

const runLine = (line: string, env: Record<string, string>) =>
  execFileSync('sh', ['-c', line], { env: { PATH: `${bin}:${process.env.PATH}`, HC_TERMINAL_ID: 't7', ...env }, encoding: 'latin1' })

describe('OSC 7577 resume report', () => {
  it('pins the protocol\'s mac: SHA-256 of the body, a colon, then the token (herdr-core\'s published report)', () => {
    expect(sha('pid=74877:time=1795543200:clear=1:dummy-token-replace-me')).toBe('c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93')
  })

  it('emits one authenticated frame with the resume argv and folder, then keeps its terminal', () => {
    const token = 'a'.repeat(64)
    const before = Math.floor(Date.now() / 1000)
    const out = runLine(reportLine('/home/u/wt é')!, { OSC7577_TOKEN: token })
    const frame = /^\x1b\]7577;(.*):mac=([0-9a-f]{64})\x07$/.exec(out)
    expect(frame).not.toBeNull()
    const [, body, mac] = frame!
    expect(mac).toBe(sha(`${body}:${token}`))
    const fields = Object.fromEntries(body!.split(':').map(p => p.split(/=(.*)/s).slice(0, 2)))
    expect(Object.keys(fields)).toEqual(['pid', 'time', 'argv', 'cwd'])
    expect(fields.pid).toMatch(/^[1-9]\d*$/)
    expect(Math.abs(Number(fields.time) - before)).toBeLessThanOrEqual(60)
    expect(fields.argv!.split(',').map(w => Buffer.from(w, 'base64').toString())).toEqual(RESUME_ARGV)
    expect(Buffer.from(fields.cwd!, 'base64').toString()).toBe('/home/u/wt é')
    // Only the characters herdr-core accepts in a value.
    expect(body).toMatch(/^[a-z]+=[A-Za-z0-9_.,+/=-]+(:[a-z]+=[A-Za-z0-9_.,+/=-]+)*$/)
    expect(fs.readFileSync(path.join(bin, 'kept'), 'utf8').trim()).toBe('keep t7')
  })

  it('reports nothing and keeps nothing without the token (a core that does not resume)', () => {
    fs.rmSync(path.join(bin, 'kept'), { force: true })
    expect(runLine(reportLine('/w')!, {})).toBe('')
    expect(fs.existsSync(path.join(bin, 'kept'))).toBe(false)
    expect(reportLine('relative')).toBeUndefined()
    expect(reportLine('/w\nx')).toBeUndefined()
  })

  it('starts now with one line, and keeps the resume line in the environment the resumed shell evaluates', () => {
    const k = withResume('setup', 'exec claude --session-id s1', 'exec claude --resume s1 go', '/w')!
    expect(k.line).toBe(`setup; ${reportLine('/w')}; exec claude --session-id s1`)
    expect(k.env).toEqual({ WHERDR_RESUME: `setup; ${reportLine('/w')}; exec claude --resume s1 go` })
    expect(runLine(RESUME_ARGV[2]!, { WHERDR_RESUME: 'echo resumed' })).toBe('resumed\n')
  })
})
