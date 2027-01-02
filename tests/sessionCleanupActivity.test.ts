import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { activityRefusal } from '../server/utils/sessionCleanup/activity'
import { createPmStore } from '../server/utils/pmStore'
import type { CoreTerminal } from '../shared/coreInventory'
import type { Run } from '../shared/pm/run'

const path = '/work/tree'
const run: Run = { task: 'DEMO-1', id: 'r1', machine: 'm', role: 'worker', program: 'omp', model: 'model', worktree: `${path}/sub`,
  branch: 'feature', instructions: '/work/note', attempt: 1, state: 'ended', startedAt: 1, terminal: 'box/t1' }
const term: CoreTerminal = { address: 'box/t2', state: 'live', cwd: '/elsewhere' }
const folders: string[] = []
afterEach(() => { for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'disk-activity-'))
  folders.push(dir)
  const store = createPmStore(dir)
  const enabled = store.setEnabled(true)
  const replies: Record<string, unknown> = {
    'terminal.list': { terminals: [], machines: [{ name: 'box', state: 'connected' }] },
    'terminal.get': { state: 'finished' },
    'doc.get': { value: null, version: 0 },
  }
  const call = async <T>(method: string, params: object): Promise<T> => {
    if (method === 'doc.get' && !('on' in params)) return { value: null } as T
    const value = replies[method]
    if (value instanceof Error) throw value
    return value as T
  }
  const check = async (local = false, workspace?: string, root?: Parameters<typeof activityRefusal>[5]) => {
    await enabled
    return activityRefusal({ call, store }, local ? undefined : 'box', local ? '' : 'm', path, workspace, root)
  }
  return { replies, check, store, terminals: (...terminals: CoreTerminal[]) => { replies['terminal.list'] = { terminals, machines: [{ name: 'box', state: 'connected' }] } } }
}

describe('disk activity guard', () => {
  it.each(['running', 'starting'] as const)('keeps a %s run before it has a terminal', async state => {
    const f = fixture()
    await f.store.saveRun({ ...run, state, terminal: undefined })
    expect(await f.check()).toMatch(/agent run/i)
  })
  it.each([{ cwd: path }, { cwd: `${path}/sub` }, { agent: 'omp', foreground: { cwd: `${path}/src`, argv: [] } }])('keeps a live terminal or agent by folder %o', async fields => {
    const f = fixture()
    f.terminals({ ...term, ...fields })
    expect(await f.check()).toMatch(/terminal/i)
  })
  it.each<Partial<CoreTerminal>>([{ address: 'box/t1' }, { labels: { 'wherdr.run': run.id } }, { labels: { 'wherdr.task': run.task } }])('keeps a shell associated with an ended run after cd %o', async fields => {
    const f = fixture()
    await f.store.saveRun(run)
    f.terminals({ ...term, ...fields })
    expect(await f.check()).toMatch(/terminal/i)
  })
  it('checks known remote addresses missing from the aggregate inventory', async () => {
    const f = fixture()
    await f.store.saveRun(run)
    f.replies['terminal.get'] = { state: 'live' }
    expect(await f.check()).toMatch(/terminal/i)
    f.replies['terminal.get'] = new Error('private')
    expect(await f.check()).toMatch(/could not check/i)
  })
  it('exempts only the exact empty owned workspace, never a live terminal that changed folders', async () => {
    const f = fixture()
    f.replies['doc.get'] = { value: { spaces: [{ id: 's', folder: path, tabs: [] }] } }
    expect(await f.check(false, 's')).toBeUndefined()
    expect(await f.check(false, 'other')).toMatch(/workspace/i)
    f.terminals({ ...term, labels: { 'herdr.space': 's' } })
    expect(await f.check(false, 's')).toMatch(/terminal/i)
  })
  it('exempts only the verified shell, never a different terminal, agent or extra tab', async () => {
    const f = fixture()
    const root = { terminal: 't2', pane: 'p1', tab: 'tab', revision: 0, pid: 57 }
    const shell = { ...term, cwd: path, pid: 57, labels: { 'herdr.space': 's', 'herdr.tab': 'tab' } }
    const tabs = [{ id: 'tab', root: { terminal: 't2' } }]
    f.replies['doc.get'] = { value: { spaces: [{ id: 's', folder: path, tabs }] } }
    f.terminals(shell)
    expect(await f.check(false, 's', root)).toBeUndefined()
    for (const change of [{ agent: 'omp' }, { pid: 58 }, { address: 'box/t3' }, { cwd: '/other' }]) {
      f.terminals({ ...shell, ...change })
      expect(await f.check(false, 's', root)).toMatch(/terminal/i)
    }
    f.terminals(shell)
    tabs.push({ id: 'other', root: { terminal: 't3' } })
    expect(await f.check(false, 's', root)).toMatch(/workspace/i)
  })
  it('keeps a workspace even without live terminals', async () => {
    const f = fixture()
    f.replies['doc.get'] = { value: { spaces: [{ id: 's', folder: `${path}/sub` }] } }
    expect(await f.check()).toMatch(/workspace/i)
    expect(await f.check(true)).toBeUndefined()
  })
  it('ignores finished terminals, other machines and sibling folders with the same prefix', async () => {
    const f = fixture()
    await f.store.saveRun({ ...run, machine: 'other', state: 'running' })
    f.terminals({ ...term, cwd: path, state: 'finished' }, { ...term, cwd: path, address: 'other/t3' }, { ...term, cwd: `${path}2` })
    f.replies['doc.get'] = { value: { spaces: [{ id: 's', folder: `${path}2` }] } }
    expect(await f.check()).toBeUndefined()
  })
  it.each([
    ['terminal.list', { terminals: [], machines: [{ name: 'box', state: 'unreachable' }] }],
    ['terminal.list', { terminals: [], machines: [] }],
    ['terminal.list', { terminals: [{ ...term, cwd: '' }], machines: [{ name: 'box', state: 'connected' }] }],
    ['terminal.list', new Error('private')], ['doc.get', new Error('private')], ['doc.get', { value: {} }],
  ] as const)('keeps when %s is offline, omitted or unreadable', async (method, reply) => {
    const f = fixture()
    f.replies[method] = reply
    expect(await f.check()).toMatch(/could not check/i)
  })
})
