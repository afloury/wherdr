import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { resetGhBudget } from '../server/utils/ghBudget'
import { actionsSettled } from '../server/utils/pmBoard'
import type { PmLaunchDeps } from '../server/utils/pmLaunch'
import { mechanicTick } from '../server/utils/pmMechanic'
import { createPmStore } from '../server/utils/pmStore'
import { cardOf, cardStatus } from '../shared/pm/board'
import { landed, planSteps } from '../shared/pm/steps'
import type { Template } from '../shared/pm/workflow'

const url = 'https://github.com/o/r/pull/1'

async function mergeTick(mode: 'action' | 'user' | 'retry', synced = false, limited = false) {
  resetGhBudget()
  const ends = mode === 'user' ? 'user' : 'action'
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-empty-'))
  try {
    const wt = path.join(dir, 'work'), bin = path.join(dir, '.local/bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.mkdirSync(wt)
    const env = { HOME: dir, PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_NOSYSTEM: '1' }
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd: wt, env, encoding: 'utf8' }).trim()
    git('init', '-q', '-b', 'stable')
    git('commit', '-qm', 'previous work', '--allow-empty')
    let head = git('rev-parse', 'HEAD')
    git('commit', '-qm', 'fix already present', '--allow-empty')
    git('clone', '-q', '--bare', '.', '../remote')
    git('remote', 'add', 'origin', '../remote')
    git('checkout', '-qb', 'task/AB-1')
    git('config', 'branch.task/AB-1.wherdrstart', git('rev-parse', 'HEAD'))
    if (synced) {
      fs.writeFileSync(path.join(wt, 'fix'), 'fixed')
      git('add', 'fix')
      git('commit', '-qm', 'task fix')
      head = git('rev-parse', 'HEAD')
      git('checkout', '-q', 'stable')
      git('merge', '--squash', 'task/AB-1')
      git('commit', '-qm', 'squashed fix')
      git('commit', '-qm', 'later base work', '--allow-empty')
      git('push', '-q', 'origin', 'stable')
      git('checkout', '-q', 'task/AB-1')
      git('reset', '-q', '--hard', 'origin/stable')
    }
    const merged = JSON.stringify({ url, baseRefName: 'stable', headRefOid: head, merged: true })
    fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh
case "$*" in
  "pr list"*"--state open"*) echo '[]';;
  "pr list"*"--state merged"*) echo '${head} stable ${merged}';;
  "pr view ${url} "*) echo 'MERGED ${head} ${url} stable ${merged}';;
  "run list"*) echo '[]';;
  "api graphql"*) echo '{}';;
  "pr list"*"--state closed"*) ${limited ? 'echo "API rate limit exceeded" >&2; exit 1' : 'exit 0'};;
  "api rate_limit"*) echo ${Math.round(Date.now() / 1000) + 1800};;
  *) echo "$*" >> "$HOME/unexpected"; exit 1;;
esac\n`, { mode: 0o755 })
    const flow: Template = { id: 'flow', taskTypes: { simple: { steps: [
      { id: 'todo' }, { id: 'work', holder: 'worker', ends: 'report' },
      { id: 'merge', ends, action: { kind: 'github.merge' } },
      { id: 'deploy', ends: 'action', action: { kind: 'pipeline.watch', branch: 'stable', timeout: '90m' } },
      { id: 'done' },
    ] } } }
    const store = createPmStore(path.join(dir, 'data'))
    await store.setEnabled(true)
    await store.saveTemplate(flow)
    await store.addProject({ key: 'AB', machine: 'm1', path: wt, base: 'stable', template: 'flow' }, async (_m, p) => p)
    const task = await store.addTask({ project: 'AB', title: 'Fix', type: 'simple' })
    await store.saveRun({ id: 'r1', task: task.id, role: 'worker', program: 'claude', model: 'm', machine: 'm1', worktree: wt, branch: 'task/AB-1', instructions: '/i', attempt: 1, state: 'ended', startedAt: 1 })
    const wait = ends === 'user' ? { yourTurn: { reason: 'user', badge: 'Merge' } as const }
      : { acting: true as const, ...(mode === 'retry' ? { watch: { from: Date.now(), next: 0 } } : {}) }
    await store.saveTask({ ...task, state: 'working', run: 'r1', step: { at: 2, started: true, since: Date.now(),
      proofs: synced && mode === 'user' ? { work: { link: url } } : {}, rounds: {}, ...wait } })
    const call = async (method: string, p: { argv: string[] }) => {
      if (method !== 'machine.exec') return method === 'terminal.list' ? { terminals: [] } : { state: 'running' }
      const r = spawnSync(p.argv[0]!, p.argv.slice(1), { env })
      return { code: r.status, stdout: r.stdout.toString('base64'), stderr: r.stderr.toString('base64') }
    }
    const deps = { store, call, machines: () => [{ key: 'm1', label: 'm1', status: 'online', local: false }] } as unknown as PmLaunchDeps
    await mechanicTick(deps, Date.now())
    await actionsSettled()
    const saved = (await store.task(task.id))!
    expect(fs.existsSync(path.join(dir, 'unexpected'))).toBe(false)
    return { saved, head, flow }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

// The merged PR belongs to a prior use of the branch name.
it.each(['action', 'user', 'retry'] as const)('ends a clean task before the %s merge and pipeline watch', async (mode) => {
  const { saved, flow } = await mergeTick(mode)
  expect(saved.log?.map(l => l.text)).toEqual(expect.arrayContaining([expect.stringMatching(/nothing to merge: .+/)]))
  expect(saved.step).toMatchObject({ done: true, proofs: {} })
  expect(saved.step?.watch).toBeUndefined()
  expect(landed(saved.step)).toBe(false)
  expect(saved.prBase).toBeUndefined()
  expect(cardStatus(cardOf(saved, planSteps(flow, saved), []))?.text).toMatch(/^nothing to merge:/)
})

it('waits out a GitHub rate limit met while checking, without closing the task', async () => {
  const { saved } = await mergeTick('user', false, true)
  expect(saved.step).toMatchObject({ at: 2, limited: expect.anything() })
  expect(saved.step?.noChange).toBeUndefined()
  expect(saved.held).toBeUndefined()
})

it.each(['action', 'user'] as const)('keeps the %s merge proof and watches the pipeline after syncing a squashed task to stable', async (mode) => {
  const { saved, head } = await mergeTick(mode, true)
  expect(saved.step).toMatchObject({ at: 3, proofs: { merge: { link: url, commit: head } }, watch: { next: expect.any(Number) } })
  expect(saved.step?.noChange).toBeUndefined()
  expect(saved.prBase).toEqual({ base: 'stable' })
  expect(saved.step?.done).not.toBe(true)
})
