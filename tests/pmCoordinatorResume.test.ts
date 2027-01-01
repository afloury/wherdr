// After herdr-core restarts, the coordinators it ended resume by themselves (server/utils/pmCoordinatorResume.ts).
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPmStore } from '../server/utils/pmStore'
import { resumeAfterRestart } from '../server/utils/pmCoordinatorResume'
import { startCoordinator } from '../server/utils/pmCoordinator'
import { forgetMemory } from '../server/utils/pmMemory'
import { patchSettings } from '../server/utils/settings'
import { HerdrError } from '../server/utils/herdr'
import { MAIN } from '../shared/pm/coordinator'
import { KEPT_WAIT_MS } from '../shared/pm/programResume'

const settings = vi.hoisted(() => ({ file: '' }))
vi.mock('../server/utils/settings', async (orig) => { const real = await orig<typeof import('../server/utils/settings')>(); return { ...real, readSettings: () => real.readSettings(settings.file) } })
const turn = (on: boolean) => patchSettings({ resumeCoordinators: on ? '1' : null }, { file: settings.file })

interface Term { state: string, reason?: string | null, labels?: Record<string, string> }
const restarted: Term = { state: 'finished', reason: 'stopped_by_restart' }
let dir = '', store: ReturnType<typeof createPmStore>, terminals: Record<string, Term> = {}
let runs: string[] = [], lines: string[] = [], freeMb = 8000, runError: Error | null = null, lostAnswer = false, offline = false, unlisted = false, silent = '', session = ''
// Run while herdr-core answers the list of a coordinator's terminals,.
let onList: (() => Promise<unknown>) | null = null
const deps = () => ({
  store, pollMs: 1, readyWatchMs: 5, launchWatchMs: 1, queueWatchMs: 5, startGapMs: 1, alfredHome: path.join(dir, 'alfred'),
  call: async (method: string, p: Record<string, unknown>) => {
    if (method === 'machine.exec') {
      if (offline) throw new HerdrError('unreachable', 'gone')
      const script = String((p.argv as string[])[2])
      const out = script.includes('/proc/meminfo') ? `MemTotal: ${16000 * 1024} kB\nMemAvailable: ${freeMb * 1024} kB\n` : script.includes('/.omp/') ? session : script.includes('$HOME"') ? '/h' : ''
      return { code: 0, stdout: Buffer.from(out).toString('base64') }
    }
    if (method === 'terminal.get' && p.terminal === silent) throw new HerdrError('unreachable', 'no answer')
    if (method === 'terminal.get') return terminals[p.terminal as string] ?? Promise.reject(new HerdrError('not_found', 'not found'))
    if (method === 'terminal.list') { await onList?.(); return { terminals: Object.entries(terminals).filter(([k]) => !unlisted || !k.startsWith('host/n')).map(([address, t]) => ({ address, ...t })) } }
    if (method === 'terminal.kill') { terminals[p.terminal as string] = { state: 'finished', reason: 'killed' }; return {} }
    if (method === 'terminal.run') {
      if (runError && !lostAnswer) throw runError
      const labels = p.labels as Record<string, string>, address = `host/n${runs.push(labels['wherdr.coordinator']!)}`
      lines.push(String(p.line))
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
const resumeByHand = (stopped?: string) => startCoordinator(deps(), 'WEB', { resume: true, ...(stopped ? { stopped } : {}) }, { local: 'http://127.0.0.1:7690' })
const coordinator = (project: string, terminal: string) => { terminals[terminal] = { state: 'live', reason: null }; return store.saveCoordinator({ project, tokenHash: 'x', terminal, ran: { program: 'claude' } }) }
// Seen running with the setting on, then all ended by a restart.
const restart = async () => { await pass(); for (const k in terminals) terminals[k] = { ...terminals[k], ...restarted } }
const log = async (key = 'WEB') => (await store.projectLog(key)).map(e => e.text)

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-resume-'))
  store = createPmStore(dir)
  await store.setEnabled(true)
  await fs.writeFile(store.files.projects, JSON.stringify({ v: 1, projects: ['API', 'WEB'].map(key => ({ key, name: key, machine: '', path: `/src/${key}`, git: false, addedAt: 1 })) }))
  terminals = {}
  await coordinator('WEB', 'host/web')
  runs = []; lines = []; freeMb = 8000; runError = null; lostAnswer = false; offline = false; unlisted = false; silent = ''; session = ''; onList = null
  settings.file = path.join(dir, 'settings.json')
  await turn(true)
  vi.spyOn(console, 'info').mockImplementation(() => {})
})
afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('a coordinator herdr-core ended in a restart', () => {
  it('takes its last conversation up again, once', async () => {
    await restart()
    expect(await pass()).toEqual(['WEB'])
    expect(await store.coordinator('WEB')).toMatchObject({ terminal: 'host/n1', ran: { program: 'claude' } })
    expect(lines[0]).toContain('--continue')
    await restart()
    expect(await pass()).toEqual(['WEB'])
    expect(await pass()).toEqual([])
    expect(runs).toEqual(['WEB', 'WEB'])
    expect((await log())[0]).toBe('resumed the last conversation after herdr-core restarted')
  })

  it('off (the default), or ended before the setting was turned on, even unseen: stays stopped', async () => {
    await turn(false)
    await restart()
    await turn(true)
    expect(await pass()).toEqual([])
    // On, off during the restart, then on again.
    await coordinator('WEB', 'host/web')
    await pass()
    await turn(false)
    await restart()
    await turn(true)
    await pass()
    // The same between two passes.
    await coordinator('WEB', 'host/web')
    await restart()
    await turn(false)
    await turn(true)
    await pass()
    expect(runs).toEqual([])
  })

  it.each([['killed'], ['exited'], [null]])('stays stopped when its terminal ended otherwise (%s), or is unknown', async (reason) => {
    await pass()
    terminals['host/web'] = { state: 'finished', reason }
    expect(await pass()).toEqual([])
    terminals = {}
    expect(await pass()).toEqual([])
  })

  it('Alfred first, then one at a time on a machine; with projects off, Alfred alone', async () => {
    await coordinator('API', 'host/api')
    await coordinator(MAIN, 'host/alfred')
    await restart()
    await store.setEnabled(false)
    for (let i = 0; i < 2; i++) await pass()
    expect(runs).toEqual([MAIN])
    await store.setEnabled(true)
    for (let i = 2; i <= 3; i++) { await pass(); expect(runs).toHaveLength(i) }
    expect(runs.slice(1).sort()).toEqual(['API', 'WEB'])
  })

  it('one that already runs elsewhere is left alone, and does not take its machine\'s turn', async () => {
    await coordinator('API', 'host/api')
    await restart()
    terminals['host/other'] = { state: 'live', reason: null, labels: { 'wherdr.install': await store.install(), 'wherdr.coordinator': 'API' } }
    expect(await pass()).toEqual(['WEB'])
    expect(runs).toEqual(['WEB'])
  })

  it('waits for its machine to have the memory it keeps free, said once', async () => {
    await restart()
    freeMb = 500
    await pass()
    await pass()
    expect(runs).toEqual([])
    expect(await log()).toEqual([expect.stringContaining('once its machine has room: 0.5 GB free')])
    freeMb = 8000
    expect(await pass()).toEqual(['WEB'])
  })

  it('a Resume by hand at the same moment makes one start, whichever comes first', async () => {
    await restart()
    let byHand: Promise<unknown> | undefined
    onList = async () => { onList = null; byHand = resumeByHand() }
    await pass()
    expect(await byHand).toEqual({ terminal: 'host/n1' })
    // Whether it runs is not known: refused, never a second one.
    silent = 'host/n1'
    await expect(resumeByHand('host/web')).rejects.toThrow('not confirmed yet')
    silent = ''
    // From a page that still shows the old one.
    expect(await resumeByHand('host/web')).toEqual({ terminal: 'host/n1' })
    expect(runs).toEqual(['WEB'])
    await restart()
    await Promise.all([resumeByHand(), pass()])
    expect(runs).toEqual(['WEB', 'WEB'])
    // Asked for while it runs, a restart still is one.
    await resumeByHand()
    expect(runs).toHaveLength(3)
  })

  it('its machine out of reach: tried again', async () => {
    await restart()
    offline = true
    await pass()
    expect(await store.coordinator('WEB')).toMatchObject({ terminal: 'host/web', ran: { program: 'claude' } })
    offline = false
    expect(await pass()).toEqual(['WEB'])
  })

  it.each([['a pass'], ['a Resume by hand']])('a start whose answer was lost is taken by %s, never doubled, and stopping it is final', async (by) => {
    await restart()
    runError = new HerdrError('unreachable', 'gone'); lostAnswer = true
    await pass()
    runError = null
    if (by === 'a pass') await pass()
    else expect(await resumeByHand()).toEqual({ terminal: 'host/n1' })
    expect((await store.coordinator('WEB'))!.terminal).toBe('host/n1')
    await pass()
    terminals['host/n1'] = { ...terminals['host/n1'], state: 'finished', reason: 'killed' }
    await pass()
    await pass()
    expect(runs).toEqual(['WEB'])
  })

  it('a start not confirmed nor listed yet: nothing else starts, until it is listed or clearly never ran', async () => {
    await restart()
    runError = new HerdrError('unreachable', 'gone'); lostAnswer = true; unlisted = true
    let byHand: Promise<unknown> | undefined
    onList = async () => { onList = null; byHand = resumeByHand(); byHand.catch(() => {}) }
    await pass()
    runError = null
    await expect(byHand).rejects.toThrow('not confirmed yet')
    await expect(startCoordinator(deps(), 'WEB', {}, { local: 'http://127.0.0.1:7690' })).rejects.toThrow('not confirmed yet')
    await pass()
    unlisted = false
    await pass()
    expect((await store.coordinator('WEB'))!.terminal).toBe('host/n1')
    expect(runs).toEqual(['WEB'])
    await coordinator('WEB', 'host/web')
    await store.updateCoordinator('WEB', f => ({ ...f, lostStart: { id: 'none', at: Date.now() - 5 * 60_000 } }))
    await resumeByHand()
    expect(runs).toEqual(['WEB', 'WEB'])
  })

  it('a start refused, or not confirmed and never seen, is logged and not tried again', async () => {
    for (const code of ['spawn_failed', 'unreachable']) {
      await coordinator('WEB', 'host/web')
      await restart()
      runError = new HerdrError(code, 'no')
      await pass()
      runError = null
      await pass()
      expect(await store.coordinator('WEB')).toMatchObject({ terminal: 'host/web' })
    }
    expect(runs).toEqual([])
    expect(await log()).toEqual([expect.stringContaining('could not resume'), expect.stringContaining('did not confirm')])
  })

  it('omp with no session file stays stopped, never a new conversation', async () => {
    await store.updateCoordinator('WEB', f => ({ ...f, ran: { program: 'omp' } }))
    await restart()
    expect(await pass()).toEqual([])
    expect(runs).toEqual([])
    expect(await log()).toEqual([expect.stringContaining('no conversation to resume')])
    expect(await store.coordinator('WEB')).toMatchObject({ terminal: 'host/web', ran: { program: 'omp' } })
    session = '/h/s.jsonl'
    await coordinator('WEB', 'host/web')
    await store.updateCoordinator('WEB', f => ({ ...f, ran: { program: 'omp' } }))
    await restart()
    expect(await pass()).toEqual(['WEB'])
    expect(lines[0]).toContain('/h/s.jsonl')
  })

  it('kept as a shell: left to herdr-core first, then resumed and the shell ended', async () => {
    const now = Date.now()
    await pass(now)
    terminals['host/web'] = { state: 'live', reason: 'stopped_by_restart' }
    await pass(now)
    await pass(now + KEPT_WAIT_MS - 1)
    expect(runs).toEqual([])
    expect(await pass(now + KEPT_WAIT_MS)).toEqual(['WEB'])
    expect(terminals['host/web']).toMatchObject({ reason: 'killed' })
  })

  it('started by a wake before: still marked to stop again after it', async () => {
    await store.updateCoordinator('WEB', f => ({ ...f, wokenBy: { what: 'wake w1', at: 5, terminal: 'host/web' } }))
    await restart()
    await pass()
    expect((await store.coordinator('WEB'))!.wokenBy).toMatchObject({ what: 'wake w1', at: 5, terminal: 'host/n1' })
  })
})
