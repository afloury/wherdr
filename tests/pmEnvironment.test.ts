import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ENV_DIR } from '../shared/pm/envRecipe'
import { checkRecipe, envChecks } from '../server/utils/pmEnvironment'
import { approveEnvRecipe, envRecipesView } from '../server/utils/pmEnvTrust'
import { createPmStore } from '../server/utils/pmStore'

let dir: string, store: ReturnType<typeof createPmStore>, status: string
// The "provider": a file per environment in $HOME/envs.
const SCRIPTS = {
  create: 'env >"$HOME/env.create"; touch "$HOME/envs/$WHERDR_ENV_ID"; echo \'{"via":"x sh -c","limits":["memory"]}\'',
  destroy: 'env >"$HOME/env.destroy"; rm -f "$HOME/envs/$WHERDR_ENV_ID"', list: 'ls "$HOME/envs"',
}
const git = (...a: string[]) => execFileSync('git', ['-C', path.join(dir, 'repo'), '-c', 'user.name=t', '-c', 'user.email=user@example.com', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' })
const push = async (scripts: Partial<typeof SCRIPTS> = {}, settings = '{"version":1}', name = 'box') => {
  const at = path.join(dir, 'repo', ENV_DIR, name)
  fs.mkdirSync(at, { recursive: true })
  for (const [k, v] of Object.entries({ ...SCRIPTS, ...scripts })) fs.writeFileSync(path.join(at, k), `#!/bin/sh\n${v}\n`, { mode: 0o755 })
  fs.writeFileSync(path.join(at, 'recipe.json'), settings)
  git('add', '-A'); git('commit', '-qm', 'x', '--allow-empty')
  return (await envRecipesView(deps(), store, 'WEB')).recipes.find(r => r.name === name)!.hash
}
const approve = async (...a: Parameters<typeof push>) => {
  const hash = await push(...a)
  await approveEnvRecipe(deps(), store, { key: 'WEB', name: a[2] ?? 'box', hash }, undefined)
  return hash
}
// machine.exec run here, in a home of its own, ended with all it started past its time as herdr-core does.
let era = 0 // counts the restarts: a wherdr that stopped never hears an answer again
let homes: Record<string, string> = {} // a computer with a home of its own; the others share dir
let maxMs = 20_000, onExec: (script: string, id?: string) => void
const deps = (born = era) => ({
  store, machines: () => [{ key: '', label: 'host', local: true, status }, { key: 'aa', label: 'laptop', local: false, status }],
  call: (_m: string, p: { argv: string[], input?: string, on?: string }) => new Promise((resolve, reject) => {
    try { onExec(p.argv[6]!, p.argv[4]) } catch (e) { return reject(e) }
    const c = execFile('setsid', ['-w', ...p.argv], { maxBuffer: 8e6, env: { PATH: process.env.PATH, HOME: homes[p.on ?? ''] ?? dir, CI_JOB_JWT: 'leak', KUBE_CONFIG_DATA: 'leak', GITHUB_TOKEN: 'leak', HC_SOCKET: 'leak' } }, (e, stdout, stderr) => {
      clearTimeout(t); if (era === born) resolve({ code: e ? Number(e.code) : 0, timed_out: late, stdout: Buffer.from(stdout).toString('base64'), stderr: Buffer.from(stderr).toString('base64') })
    })
    let late = false
    const t = setTimeout(() => { late = true; execFile('pkill', ['-KILL', '-s', String(c.pid)]); execFile('pkill', ['-KILL', '-P', String(c.pid)]) }, maxMs)
    c.stdin!.end(Buffer.from(p.input ?? '', 'base64'))
  }),
}) as unknown as Parameters<typeof checkRecipe>[0]
const check = (hash: unknown, o: { name?: string, user?: boolean, on?: string | null, machine?: string } = {}) =>
  checkRecipe(deps(), { key: 'WEB', name: o.name ?? 'box', hash, machine: o.machine ?? o.on?.slice(2) ?? '' }, o.user ?? true, async () => (o.on === null ? {} : { envMachine: o.on ?? 'm:' }))
const last = async () => (await envChecks(store, 'WEB'))[0]!
const settled = () => vi.waitFor(async () => { const c = await last(); expect(c.state === 'gone' || !!c.stuck).toBe(true); return c }, 15_000)
const left = () => fs.readdirSync(path.join(dir, 'envs'))
const marks = () => fs.readdirSync(path.join(dir, '.local/state/wherdr-env')).filter(f => f !== 'computer')
const cleared = () => vi.waitFor(() => expect(marks()).toEqual([])) // its folder goes just after the record says gone
const mark = (id: string, f = '') => path.join(dir, '.local/state/wherdr-env', id, f)

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-run-')); fs.mkdirSync(path.join(dir, 'envs'))
  store = createPmStore(path.join(dir, 'projects')); status = 'online'; maxMs = 20_000; onExec = () => {}; homes = {}; era++
  execFileSync('git', ['init', '-q', '-b', 'main', path.join(dir, 'repo')]); git('remote', 'add', 'origin', path.join(dir, 'repo'))
  await store.setEnabled(true)
  fs.writeFileSync(store.files.projects, JSON.stringify({ v: 1, projects: [{ key: 'WEB', name: 'Web', machine: '', path: path.join(dir, 'repo'), addedAt: 1 }] }))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

it('makes one, finds it, removes it and proves it gone, recorded before create, with a clean environment', async () => {
  let before: unknown
  onExec = (s) => { if (s === 'create') before = JSON.parse(fs.readFileSync(path.join(store.files.envs, fs.readdirSync(store.files.envs)[0]!), 'utf8')).state }
  fs.writeFileSync(path.join(dir, 'envs/other'), '')
  await check(await approve())
  expect(await settled()).toMatchObject({ state: 'gone', unlimited: ['cpus', 'disk'], strays: ['other'] })
  await cleared()
  expect([before, (await last()).error, left(), marks()]).toEqual(['creating', undefined, ['other'], []])
  const names = (s: string) => fs.readFileSync(path.join(dir, `env.${s}`), 'utf8').split('\n').filter(l => /^\w+=/.test(l)).map(l => l.split('=')[0]).filter(n => !['PWD', '_', 'SHLVL', 'OLDPWD'].includes(n!)).sort()
  expect(names('destroy')).toEqual(['HOME', 'LANG', 'PATH', 'WHERDR_ENV_ID', 'WHERDR_INSTALL_ID'])
  expect(names('create').filter(n => n!.startsWith('WHERDR_'))).toHaveLength(7)
})

it('runs nothing without the user, their yes to these files, a computer, or projects on', async () => {
  onExec = (s) => { if (s) throw new Error('ran') }
  const hash = await approve()
  await expect(check(hash, { user: false })).rejects.toMatchObject({ code: 'forbidden' })
  for (const [h, name] of [['other', 'box'], [undefined, 'box'], [hash, 'gone'], [hash, '../WEB/box']] as const) await expect(check(h, { name })).rejects.toMatchObject({ code: 'changed' })
  await expect(check(hash, { on: null })).rejects.toThrow('Choose the computer')
  await expect(check(hash, { on: 'm:aa', machine: '' })).rejects.toThrow('not the saved one')
  status = 'offline'
  await expect(check(hash, { on: 'm:aa' })).rejects.toMatchObject({ code: 'unreachable' })
  status = 'online'
  await push({ create: 'rm -rf x' }) // changed on the base branch since the yes
  await expect(check(hash)).rejects.toMatchObject({ code: 'changed' })
  await push()
  await store.setEnabled(false)
  await expect(check(hash)).rejects.toMatchObject({ code: 'pm_off' })
  expect(await store.envs()).toEqual([])
})

it('says why a computer cannot run it before anything is made', async () => {
  await check(await approve({ list: 'echo no engine here >&2; exit 3' }))
  expect((await settled()).error).toBe('list failed (exit 3): no engine here')
  expect(fs.existsSync(path.join(dir, 'env.create'))).toBe(false)
})

it.each([
  ['fails halfway', 'touch "$HOME/envs/$WHERDR_ENV_ID"; echo broken >&2; exit 1', 'create failed (exit 1): broken'],
  ['prints too much', 'touch "$HOME/envs/$WHERDR_ENV_ID"; yes', 'create printed more than 64 KB'],
  ['prints no JSON', 'touch "$HOME/envs/$WHERDR_ENV_ID"; echo hi', 'create did not print one JSON object'],
  ['makes nothing', 'echo \'{"via":"x","limits":[]}\'', 'list does not show the environment'],
])('a create that %s is removed too', async (_n, create, why) => {
  await check(await approve({ create }))
  const c = await settled()
  expect([c.state, left()]).toEqual(['gone', []])
  expect(c.error).toContain(why)
})

it('ends a create past its time, with all it started, and removes what it made', async () => {
  maxMs = 1500
  await check(await approve({ create: 'touch "$HOME/envs/$WHERDR_ENV_ID"; sleep 60 & sleep 60' }))
  expect(await settled()).toMatchObject({ state: 'gone', error: 'create took more than 10 minutes and was ended' })
  await cleared()
  expect([left(), marks()]).toEqual([[], []])
})
