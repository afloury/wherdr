import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { removeCheckout } from '../server/utils/sessionCleanup/checkouts'
import { createSessionCleanup, type MachineCleanup } from '../server/utils/sessionCleanup/engine'
import { harnessFiles } from '../server/utils/sessionCleanup/harness'
import { JOURNAL } from '../server/utils/sessionCleanup/journal'
import { endRefusal, mayResume, type Evidence } from '../server/utils/sessionCleanup/lifecycle'
import type { Observation } from '../server/utils/sessionCleanup/records'
import type { Run, Task } from '../shared/pm/run'
import { RESTART_REASONS } from '../shared/coreInventory'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cleanup-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function fixture() {
  const file = join(dir, 'state.json')
  let now = 1
  const restart = () => createSessionCleanup(file, () => now)
  const engine = restart()
  const row: Observation = {
    owner: { id: 'a', pid: 43, start: 'start', generation: '', program: 'omp', session: 'one', agent: 'main' },
    alive: false, ended: true, tempsDone: false,
    trees: [{ id: 'b', owner: 'a', repo: '/repo', path: '/side', identity: '1:2:3:4', branch: 'topic' }],
  }
  const journal = { rows: [row], home: dir }
  const evidence: Evidence = { generation: '', machine: '', tasks: [], runs: [], observedExit: false, resumed: false, online: true }
  const checkout = vi.fn<MachineCleanup['checkout']>(async () => ({ name: 'side', kind: 'checkout', status: 'cleared', reason: 'Removed' }))
  const temps = vi.fn<MachineCleanup['temps']>(async () => [])
  const mark = vi.fn<MachineCleanup['mark']>(async () => {})
  const machine: MachineCleanup = {
    key: '', evidence: async () => evidence, mark, checkout, temps, read: async () => journal,
    context: () => ({ exec: async () => { throw new Error('Unexpected command') }, inUse: async () => undefined }),
  }
  function enable() {
    engine.toggle(true)
    evidence.generation = row.owner.generation = engine.generation()
  }
  const observe = (instance = engine) => instance.observe(machine, instance.generation(), journal)
  return { row, engine, journal, evidence, observe, enable, restart, checkout, temps, mark, machine, retry: () => { now += 60_000 } }
}

describe('session exit receipts', () => {
  it('never adopts receipts from before opt-in or an earlier generation', async () => {
    const f = fixture()
    expect(f.engine.view()).toEqual({ enabled: false, kept: [] })
    await f.observe()
    f.engine.toggle(true)
    await f.observe()
    f.enable()
    f.engine.toggle(false)
    await f.observe()
    f.engine.toggle(true)
    await f.observe()
    expect(f.checkout).not.toHaveBeenCalled()
    expect(f.temps).not.toHaveBeenCalled()
  })
  it('acts on child return while the parent is still running, not on idle', async () => {
    const f = fixture(); f.enable()
    f.row.alive = true
    f.row.owner.parent = 'root'
    f.row.ended = false
    await f.observe()
    expect(f.checkout).not.toHaveBeenCalled()
    f.row.ended = true
    await f.observe()
    expect(f.checkout).toHaveBeenCalledOnce()
    expect(f.temps).not.toHaveBeenCalled()
    expect(f.mark).not.toHaveBeenCalledWith(f.row.owner, 'done')
    f.row.trees = []
    await f.observe()
    expect(f.temps).not.toHaveBeenCalled()
    f.row.alive = false
    await f.observe()
    expect(f.temps).toHaveBeenCalledOnce()
    expect(f.mark).toHaveBeenCalledWith(f.row.owner, 'done')
  })
  it('keeps an open PR across restart, then clears once the reason is gone', async () => {
    const f = fixture(); f.enable()
    f.checkout.mockResolvedValueOnce({ kind: 'checkout', status: 'kept', name: 'side', reason: 'Open pull request' })
    await f.observe()
    const next = f.restart()
    expect(next.generation()).toBe(f.engine.generation())
    expect(next.view().kept).toEqual([{ name: 'side', machine: '', reason: 'Open pull request' }])
    await f.observe(next)
    expect(next.view().kept).toEqual([])
    expect(f.mark).toHaveBeenCalledWith(f.row.owner, 'clear', f.row.trees[0])
  })
  it('drops a manually removed checkout from Kept on retry without a resume notice', async () => {
    const f = fixture(); f.enable()
    const { owner } = f.row
    owner.id = randomUUID()
    const tree = f.row.trees[0]!
    Object.assign(tree, { id: randomUUID(), owner: owner.id, repo: join(dir, 'repo'), path: join(dir, 'side') })
    mkdirSync(tree.path)
    const cwd = join(dir, '.cache/wherdr/session-cleanup')
    const folder = join(cwd, 'owners', owner.id)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    writeFileSync(join(cwd, 'enabled'), owner.generation, { mode: 0o600 })
    writeFileSync(join(cwd, 'journal.cjs'), JOURNAL)
    writeFileSync(join(cwd, 'owners.mjs'), harnessFiles['owners.mjs']!)
    writeFileSync(join(folder, 'owner.json'), JSON.stringify(owner), { mode: 0o600 })
    writeFileSync(join(folder, `tree-${tree.id}.json`), JSON.stringify(tree), { mode: 0o600 })
    f.row.tempsDone = true
    writeFileSync(join(folder, 'temps'), owner.id, { mode: 0o600 })
    const options = { cwd, env: { HOME: dir, PATH: process.env.PATH }, encoding: 'utf8' } as const
    f.machine.mark = async (owner, action, tree) => {
      execFileSync(process.execPath, ['journal.cjs', owner.generation, action, owner.id, tree?.id ?? ''], options)
    }
    f.machine.context = () => ({
      exec: async (script, args) => ({ code: 0, out: execFileSync('/bin/sh', ['-c', script, 'sh', ...args], options), err: '' }),
      inUse: async () => 'In use',
    })
    f.machine.checkout = (ctx, tree) => removeCheckout(ctx, tree, ['main'])
    await f.observe()
    expect(f.engine.view().kept).toEqual([{ machine: '', name: 'repo/side', reason: 'In use' }])

    rmSync(tree.path, { recursive: true })
    f.retry()
    await f.observe()
    expect(f.engine.view().kept).toEqual([])
    expect(existsSync(join(folder, `tree-${tree.id}.json`))).toBe(false)
    expect.soft(existsSync(join(folder, `cleared-${tree.id}.json`))).toBe(false)
    const resume = `import { notices } from './owners.mjs'; notices(JSON.parse(process.argv[1]), console.log)`
    expect(execFileSync(process.execPath, ['--input-type=module', '-e', resume, JSON.stringify({ ...owner, id: randomUUID() })], options)).toBe('')
  })
  it('retries private scratch and processes without showing them alongside kept checkouts', async () => {
    const f = fixture(); f.enable()
    const busy = [
      { kind: 'process', name: 'PID 123', status: 'kept', reason: 'Busy' },
      { kind: 'scratch', name: 'Temporary files', status: 'kept', reason: 'In use' },
    ] as const
    f.temps.mockResolvedValueOnce([...busy]).mockResolvedValueOnce([...busy])
    f.checkout.mockResolvedValueOnce({ kind: 'checkout', status: 'kept', name: 'side', reason: 'Open pull request' })
    await f.observe()
    expect(f.engine.view().kept).toEqual([{ name: 'side', machine: '', reason: 'Open pull request' }])
    f.retry()
    await f.observe()
    expect(f.engine.view().kept).toEqual([])
    expect(f.mark).not.toHaveBeenCalledWith(f.row.owner, 'done')
    f.row.trees = []
    await f.observe(f.restart())
    expect(f.temps).toHaveBeenCalledTimes(3)
    expect(f.mark).toHaveBeenCalledWith(f.row.owner, 'done')
  })
  it('does not present a failed session bookkeeping step as a kept checkout', async () => {
    const f = fixture(); f.enable()
    f.mark.mockImplementation(async (_, action) => { if (action === 'done') throw Error('Offline') })
    await f.observe()
    expect(f.checkout).toHaveBeenCalledOnce()
    expect(f.engine.view().kept).toEqual([])
    f.row.trees = []
    f.mark.mockClear()
    f.retry()
    await f.observe()
    expect(f.mark).toHaveBeenCalledWith(f.row.owner, 'done')
  })
  it('does not allow a revocation or changed receipt during a pass', async () => {
    const f = fixture(); f.enable()
    f.machine.temps = async ctx => {
      const changed = { ...f.row, trees: [{ ...f.row.trees[0]!, identity: '5:6:7:8' }] }
      f.machine.read = async () => ({ ...f.journal, rows: [changed] })
      f.engine.toggle(false)
      expect(await ctx.canApply()).toBe(false)
      return []
    }
    await f.observe()
    expect(f.checkout).not.toHaveBeenCalled()
    expect(f.engine.view().enabled).toBe(false)
  })
  it.each(['crash', 'offline', 'restart', 'stale'])('requires continuous observation of an external crash: %s', async reason => {
    const f = fixture(); f.enable()
    f.row.alive = true; f.row.ended = false
    await f.observe()
    if (reason === 'offline') f.engine.disconnected('')
    if (reason === 'stale') f.retry()
    f.row.alive = false
    await f.observe(reason === 'restart' ? f.restart() : f.engine)
    expect(f.checkout).toHaveBeenCalledTimes(reason === 'crash' ? 1 : 0)
  })
  it.each([...RESTART_REASONS, 'missing', 'lost', 'live', 'resumed', 'offline'])('never treats %s as an exit', async reason => {
    const f = fixture(); f.enable()
    f.row.owner.terminal = 't1'
    if (reason !== 'missing') f.evidence.terminal = { address: 't1', cwd: '/repo', state: ['lost', 'live'].includes(reason) ? reason : 'finished', reason: RESTART_REASONS.includes(reason) ? reason : 'exited' }
    f.evidence.resumed = reason === 'resumed'
    f.evidence.online = reason !== 'offline'
    expect(endRefusal(f.row, f.evidence)).toBeTruthy()
  })
  it('waits when the shell an external session ran in was lost or restarted, not while it lives on', () => {
    const f = fixture(); f.enable()
    f.row.owner.shell = 't1'
    const shell = (state?: string, reason?: string) => endRefusal(f.row, { ...f.evidence, terminal: state ? { address: 't1', cwd: '/repo', state, reason } : undefined })
    expect(shell('live')).toBeUndefined()
    expect(shell('finished', 'exited')).toBeUndefined()
    expect(shell()).toBeTruthy()
    expect(shell('lost')).toBeTruthy()
    for (const reason of RESTART_REASONS) expect(shell('finished', reason)).toBeTruthy()
  })
  it('removes nothing of a session with a damaged record, and still cleans the others', async () => {
    const f = fixture(); f.enable()
    f.journal.rows.unshift({ ...f.row, owner: { ...f.row.owner, id: 'damaged', session: 'two' }, trees: [], unreadable: true })
    await f.observe()
    expect(f.checkout).toHaveBeenCalledOnce()
    expect(f.temps).toHaveBeenCalledOnce()
    expect(f.temps).toHaveBeenCalledWith(expect.anything(), f.row.owner)
    expect(f.mark).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'damaged' }), expect.anything())
  })
  it('keeps what a resumed conversation may still use when its id is not known', () => {
    const owner = { ...fixture().row.owner, program: 'claude', agent: '', session: 'one' }
    const live = (change: object, seen: object = {}) => ({ owner: { ...owner, id: 'b', session: 'b', ...change }, alive: true, ended: false, tempsDone: false, trees: [], ...seen })
    expect(mayResume(owner, live({ session: 'one' }))).toBe(true)
    expect(mayResume(owner, live({ resumes: true }))).toBe(true)
    expect(mayResume(owner, live({ session: 'two', resumes: true }))).toBe(false)
    expect(mayResume({ ...owner, session: 'a' }, live({ session: 'two', resumes: true }))).toBe(true)
    expect(mayResume(owner, live({}))).toBe(false)
    expect(mayResume(owner, live({ resumes: true, program: 'codex' }))).toBe(false)
    expect(mayResume(owner, live({ resumes: true }, { alive: false }))).toBe(false)
  })
  it.each(['exited', 'killed', 'signaled'])('accepts a confirmed terminal exit: %s', async reason => {
    const f = fixture(); f.enable()
    f.row.owner.terminal = 't1'; f.row.ended = false
    f.evidence.terminal = { address: 't1', cwd: '/repo', state: 'finished', reason }
    await f.observe()
    expect(f.checkout).toHaveBeenCalledOnce()
  })
  it('forgets an expired terminal record only after a confirmed end', async () => {
    const f = fixture(); f.enable()
    f.row.owner.terminal = 't1'
    f.evidence.terminalExpired = true
    await f.observe()
    expect(f.checkout).not.toHaveBeenCalled()
    f.evidence.terminalExpired = false
    f.evidence.terminal = { address: 't1', cwd: '/repo', state: 'finished', reason: 'exited' }
    f.checkout.mockResolvedValueOnce({ kind: 'checkout', status: 'kept', name: 'side', reason: 'Open pull request' })
    f.retry()
    await f.observe()
    const expired: Evidence = { ...f.evidence, terminal: undefined, terminalExpired: true, confirmedEnd: true, observedExit: true }
    expect(endRefusal(f.row, expired)).toBeUndefined()
    expect(endRefusal(f.row, { ...expired, terminalExpired: false })).toBeTruthy()
    expect(endRefusal(f.row, { ...expired, resumed: true })).toBeTruthy()
    expect(endRefusal({ ...f.row, alive: true }, expired)).toBeTruthy()
    expect(endRefusal({ ...f.row, alive: true }, { ...expired, terminal: { address: 't1', cwd: '/repo', state: 'live' } })).toBeTruthy()
    expect(endRefusal(f.row, { ...expired, terminal: { address: 't1', cwd: '/repo', state: 'finished', reason: RESTART_REASONS[0] } })).toBeTruthy()
    Object.assign(f.evidence, { terminal: undefined, terminalExpired: true })
    f.retry()
    await f.observe()
    expect(f.engine.view().kept).toEqual([])
    expect(f.mark).toHaveBeenCalledWith(f.row.owner, 'done')
  })
  it.each(['working', 'waiting', 'moved', 'another machine', 'paused', 'parked', 'restoring', 'run ended', 'parent active'])('clears a returned child on a live open board task unless protected: %s', async reason => {
    const f = fixture(); f.enable()
    Object.assign(f.row.owner, { task: 'DEMO-1', run: 'run', terminal: 't1' })
    if (reason !== 'parent active') f.row.owner.parent = 'root'
    f.row.alive = true
    f.evidence.terminal = { address: 't1', cwd: '/repo', state: 'live' }
    f.evidence.tasks = [{ id: 'DEMO-1', machine: reason === 'another machine' ? 'another' : '', state: reason === 'waiting' ? 'waiting' : 'working',
      move: reason === 'moved' ? { toLabel: 'box' } : undefined, stopped: reason === 'paused' ? { at: 1 } : undefined,
      parked: reason === 'parked' ? { at: 1 } : undefined } as Task]
    f.evidence.runs = [{ id: 'run', machine: '', task: 'DEMO-1',
      state: reason === 'restoring' ? 'starting' : reason === 'run ended' ? 'ended' : 'running' } as Run]
    await f.observe()
    expect(f.checkout).toHaveBeenCalledTimes(['working', 'waiting'].includes(reason) ? 1 : 0)
    expect(f.temps).not.toHaveBeenCalled()
    expect(f.mark).not.toHaveBeenCalledWith(f.row.owner, 'done')
  })
  it.each(['open', 'paused', 'parked', 'waiting', 'released', 'moved', 'restoring', 'crash recovery'])('protects a board task: %s', async reason => {
    const f = fixture(); f.enable()
    f.row.owner.task = 'DEMO-1'; f.row.owner.run = 'run'
    f.evidence.tasks = [{ id: 'DEMO-1', machine: reason === 'moved' ? 'another' : '', state: reason === 'waiting' ? 'waiting' : 'working',
      step: { done: ['paused', 'parked', 'moved', 'restoring'].includes(reason) }, stopped: reason === 'paused' ? { at: 1 } : undefined,
      parked: reason === 'parked' ? { at: 1 } : undefined } as Task]
    f.evidence.runs = [{ id: 'run', machine: '', task: 'DEMO-1', state: reason === 'restoring' ? 'starting' : 'ended', endedBy: reason === 'released' ? 'released' : 'lost' } as Run]
    await f.observe()
    expect(f.checkout).not.toHaveBeenCalled()
    expect(f.temps).not.toHaveBeenCalled()
  })
})
