// After herdr-core restarts, the coordinators it ended resume by themselves (server/utils/pmCoordinatorResume.ts).
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPmStore } from '../server/utils/pmStore'
import { resumeAfterRestart } from '../server/utils/pmCoordinatorResume'
import { startCoordinator } from '../server/utils/pmCoordinator'
import { forgetMemory } from '../server/utils/pmMemory'
import { HerdrError } from '../server/utils/herdr'
import { MAIN } from '../shared/pm/coordinator'
import { KEPT_WAIT_MS } from '../shared/pm/programResume'

const settings = vi.hoisted(() => ({ value: {} as Record<string, string> }))
vi.mock('../server/utils/settings', async orig => ({ ...(await orig<object>()), readSettings: async () => settings.value }))

interface Term { state: string, reason?: string | null, labels?: Record<string, string> }
const restarted: Term = { state: 'finished', reason: 'stopped_by_restart' }
let dir = '', store: ReturnType<typeof createPmStore>, terminals: Record<string, Term> = {}
let runs: string[] = [], freeMb = 8000, runError: Error | null = null, lostAnswer = false
// Run while herdr-core answers the list of a coordinator's terminals.
let onList: (() => Promise<unknown>) | null = null
const deps = () => ({
  store, pollMs: 1, readyWatchMs: 5, launchWatchMs: 1, queueWatchMs: 5, startGapMs: 1, alfredHome: path.join(dir, 'alfred'),
  call: async (method: string, p: Record<string, unknown>) => {
    if (method === 'machine.exec') {
      const script = String((p.argv as string[])[2])
      const out = script.includes('/proc/meminfo') ? `MemTotal: ${16000 * 1024} kB\nMemAvailable: ${freeMb * 1024} kB\n` : script.includes('$HOME"') ? '/h' : ''
      return { code: 0, stdout: Buffer.from(out).toString('base64') }
    }
    if (method === 'terminal.get') return terminals[p.terminal as string] ?? Promise.reject(new HerdrError('not_found', 'not found'))
    if (method === 'terminal.list') { await onList?.(); return { terminals: Object.entries(terminals).map(([address, t]) => ({ address, ...t })) } }
    if (method === 'terminal.kill') { terminals[p.terminal as string] = { state: 'finished', reason: 'killed' }; return {} }
    if (method === 'terminal.run') {
      if (runError && !lostAnswer) throw runError
      const labels = p.labels as Record<string, string>, address = `host/n${runs.push(labels['wherdr.coordinator']!)}`
      expect(p.line).toContain('--continue')
      terminals[address] = { state: 'live', reason: null, labels }
      if (runError) throw runError
      return { address }
    }
    return {}
  },
  machines: () => [{ key: '', label: 'here', local: true, status: 'online' }],
  panes: () => Object.entries(terminals).filter(([, t]) => t.state === 'live').map(([coreAddress, t]) => ({ id: coreAddress, coreAddress, status: 'idle', agent: 'claude', ...(t.reason ? { lostToRestart: true } : {}) })),
}) as never
const pass = (now?: number) => { forgetMemory(''); return resumeAfterRestart(deps(), now) }
const log = async (key = 'WEB') => (await store.projectLog(key)).map(e => e.text)

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-resume-'))
  store = createPmStore(dir)
  await store.setEnabled(true)
  await fs.writeFile(store.files.projects, JSON.stringify({ v: 1, projects: ['API', 'WEB'].map(key => ({ key, name: key, machine: '', path: `/src/${key}`, git: false, addedAt: 1 })) }))
  await store.saveCoordinator({ project: 'WEB', tokenHash: 'x', terminal: 'host/web', ran: { program: 'claude' } })
  terminals = { 'host/web': { ...restarted } }
  runs = []; freeMb = 8000; runError = null; lostAnswer = false; onList = null
  settings.value = { resumeCoordinators: '1' }
  vi.spyOn(console, 'info').mockImplementation(() => {})
})
afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('a coordinator herdr-core ended in a restart', () => {
  it('takes its last conversation up again, once', async () => {
    expect(await pass()).toEqual(['WEB'])
    expect(await store.coordinator('WEB')).toMatchObject({ terminal: 'host/n1', ran: { program: 'claude' } })
    expect(await pass()).toEqual([])
    expect(runs).toEqual(['WEB'])
    expect(await log()).toEqual(['resumed the last conversation after herdr-core restarted'])
    // The next restart ends another terminal: again.
    terminals['host/n1'] = { ...restarted }
    expect(await pass()).toEqual(['WEB'])
  })

  it('off (the default): stays stopped, and turning the setting on later does not start it', async () => {
    settings.value = {}
    expect(await pass()).toEqual([])
    settings.value = { resumeCoordinators: '1' }
    expect(await pass()).toEqual([])
    expect(runs).toEqual([])
  })

  it.each([['killed'], ['exited'], [null]])('stays stopped when its terminal ended otherwise (%s), or is unknown', async (reason) => {
    terminals['host/web'] = { state: 'finished', reason }
    expect(await pass()).toEqual([])
    terminals = {}
    expect(await pass()).toEqual([])
  })

  it('Alfred first, then one at a time on a machine', async () => {
    await store.saveCoordinator({ project: 'API', tokenHash: 'x', terminal: 'host/api', ran: { program: 'claude' } })
    await store.saveCoordinator({ project: MAIN, tokenHash: 'x', terminal: 'host/alfred', ran: { program: 'claude' } })
    Object.assign(terminals, { 'host/api': { ...restarted }, 'host/alfred': { ...restarted } })
    for (let i = 1; i <= 3; i++) { await pass(); expect(runs).toHaveLength(i) }
    expect(runs[0]).toBe(MAIN)
    expect(runs.slice(1).sort()).toEqual(['API', 'WEB'])
  })

  it('with projects off, Alfred alone', async () => {
    await store.saveCoordinator({ project: MAIN, tokenHash: 'x', terminal: 'host/alfred', ran: { program: 'claude' } })
    terminals['host/alfred'] = { ...restarted }
    await store.setEnabled(false)
    await pass()
    await pass()
    expect(runs).toEqual([MAIN])
  })

  it('waits for its machine to have the memory it keeps free, said once', async () => {
    freeMb = 500
    await pass()
    await pass()
    expect(runs).toEqual([])
    expect(await log()).toEqual([expect.stringContaining('once its machine has room: 0.5 GB free')])
    freeMb = 8000
    expect(await pass()).toEqual(['WEB'])
  })

  it('never beside one the user started meanwhile', async () => {
    onList = async () => { onList = null; await store.updateCoordinator('WEB', f => ({ ...f, terminal: 'host/user' })) }
    expect(await pass()).toEqual([])
    terminals = { 'host/web': { ...restarted } }
    await store.updateCoordinator('WEB', f => ({ ...f, terminal: 'host/web' }))
    await Promise.all([pass(), startCoordinator(deps(), 'WEB', { resume: true }, { local: 'http://127.0.0.1:7690' })])
    expect(runs).toEqual(['WEB'])
  })

  it('its machine out of reach: tried again, but not beside a start whose answer was lost', async () => {
    runError = new HerdrError('unreachable', 'gone')
    await pass()
    expect(await store.coordinator('WEB')).toMatchObject({ terminal: 'host/web', ran: { program: 'claude' } })
    lostAnswer = true
    await pass()
    runError = null
    await pass()
    expect(runs).toEqual(['WEB'])
  })

  it('a start refused is logged and not tried again', async () => {
    runError = new HerdrError('spawn_failed', 'no such program')
    await pass()
    runError = null
    await pass()
    expect(runs).toEqual([])
    expect(await log()).toEqual([expect.stringContaining('could not resume')])
    expect(await store.coordinator('WEB')).toMatchObject({ terminal: 'host/web' })
  })

  it('kept as a shell: left to herdr-core first, then resumed and the shell ended', async () => {
    const now = Date.now()
    terminals['host/web'] = { state: 'live', reason: 'stopped_by_restart' }
    await pass(now)
    await pass(now + KEPT_WAIT_MS - 1)
    expect(runs).toEqual([])
    expect(await pass(now + KEPT_WAIT_MS)).toEqual(['WEB'])
    expect(terminals['host/web']).toMatchObject({ reason: 'killed' })
  })

  it('started by a wake before: still marked to stop again after it', async () => {
    await store.saveCoordinator({ ...(await store.coordinator('WEB'))!, wokenBy: { what: 'wake w1', at: 5, terminal: 'host/web' } })
    await pass()
    expect((await store.coordinator('WEB'))!.wokenBy).toMatchObject({ what: 'wake w1', at: 5, terminal: 'host/n1' })
  })
})
