import { expect, test, type Worker } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture, startCore } from './core'
import { decisionKey } from '../../server/utils/alertsOver'
import { common } from '../../shared/pm/examples'

// Chromium's headless shell denies notifications even after a permission grant.
test.use({
  channel: ({ channel }, use) => use(channel ?? 'chromium'),
  serviceWorkers: 'allow',
  launchOptions: { args: ['--disable-features=NativeNotifications'] },
})

interface PushWorker {
  registration: ServiceWorkerRegistration
  PushEvent: new (type: string, init: { data: string }) => Event
}

const pushTo = (worker: Worker, payload: object) => worker.evaluate(async (data) => {
  const sw = self as unknown as PushWorker
  let work: Promise<unknown> | undefined
  const event = new sw.PushEvent('push', { data })
  Object.defineProperty(event, 'waitUntil', { value: (p: Promise<unknown>) => { work = p } })
  self.dispatchEvent(event)
  await work
}, JSON.stringify(payload))
const shownBy = (worker: Worker) => worker.evaluate(async () => (await (self as unknown as PushWorker).registration.getNotifications()).map(n => n.tag).sort())

// The rules for each kind are in tests/openAlerts.test.ts; here, that the open app applies them.
test('open app: settled notifications close, then the one of the conversation opened; a decision that waits and an unread one stay; closed app: the next push clears what is over', async ({ page, context }) => {
  const base = { ...fixture.inventory.terminals[0]!, cols: 80, rows: 24 }
  const finished = { ...base, address: 'host-a/t8', name: 'finished-agent', template: 'devin', argv: ['devin', '-r', 'devin-idle'], turn: 3, labels: { 'herdr.seen': '2' }, status: { state: 'idle', app: 'devin' } }
  const unread = { ...finished, address: 'host-a/t9', name: 'unread-agent' }
  const terminals = [finished, unread]
  const idle = readFileSync(new URL('../fixtures/devin-idle-edits.txt', import.meta.url), 'utf8')
  let data = ''
  const saveTask = async (extra: object) => {
    const file = join(data, 'projects/tasks/DEMO-1.json')
    await writeFile(`${file}.tmp`, JSON.stringify({ id: 'DEMO-1', project: 'DEMO', title: 'Draft', description: '', type: 'feature-split', state: 'proposed', createdAt: 1, ...extra }))
    await rename(`${file}.tmp`, file)
  }
  const core = await startCore(call =>
    call.method === 'terminal.list' ? { ...fixture.inventory, machines: [{ name: 'host-a', state: 'connected' }], terminals }
    : call.method === 'events.subscribe' ? { seq: 1, terminals }
    : call.method === 'terminal.read' ? { text: idle }
    : call.method === 'terminal.get' ? terminals.find(t => t.address === call.params.terminal) ?? { address: call.params.terminal, state: 'finished' }
    : call.method === 'machine.exec' ? { code: 0, stdout: call.params.argv[2] === 'printf %s "$HOME"' ? Buffer.from('/home/user').toString('base64') : '', stderr: '' }
    : undefined, async (dir) => {
    data = dir
    for (const d of ['tasks', 'workflows']) await mkdir(join(dir, 'projects', d), { recursive: true })
    await writeFile(join(dir, 'projects/pm.json'), JSON.stringify({ enabled: true }))
    await writeFile(join(dir, 'projects/projects.json'), JSON.stringify({ projects: [{ key: 'DEMO', name: 'Demo', machine: '', path: '/workspace/demo', addedAt: 1 }] }))
    await writeFile(join(dir, 'projects/workflows/DEMO.json'), JSON.stringify(common))
    await saveTask({ stopped: { at: 5, by: 'user', why: '' } })
  })
  try {
    await context.grantPermissions(['notifications'], { origin: core.url })
    const panes = new Map<string, string>()
    page.on('websocket', ws => ws.on('framereceived', ({ payload }) => {
      try { for (const p of JSON.parse(String(payload)).panes ?? []) if (p.coreAddress) panes.set(p.coreAddress, p.id) } catch { /* not a state */ }
    }))
    await page.clock.install()
    await core.open(page)
    await page.evaluate(() => navigator.serviceWorker.ready)
    await expect.poll(() => panes.size).toBe(2)
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker')
    const push = (payload: object) => pushTo(worker, payload), shown = () => shownBy(worker)
    // The app's next look, 10 s later.
    const look = async () => { await page.clock.fastForward(10_000); return shown() }
    const tag = (address: string) => `pane-${panes.get(address)!}`
    const [read, other] = [tag(finished.address), tag(unread.address)]

    // A question its agent no longer waits on, a decision that still waits, one without detail (an older version's).
    await push({ title: 'Answered', tag: read, about: { at: 1, kind: 'needs-you' } })
    await push({ title: 'Unread', tag: other, about: { at: 1, kind: 'finished', turn: 3 } })
    await push({ title: 'Older', tag: 'older' })
    await push({ title: '1 decision waits for you', tag: 'pm-decisions', about: { at: 1, decisions: [decisionKey('stopped:DEMO-1:5')] } })
    await expect.poll(look, { intervals: [500] }).toEqual(['older', other, 'pm-decisions'].sort())
    await saveTask({})
    await expect.poll(look, { intervals: [500] }).toEqual(['older', other].sort())

    await push({ title: 'Finished', tag: read, about: { at: 2, kind: 'finished', turn: 3 } })
    await page.evaluate((id) => { location.hash = `#/a/${encodeURIComponent(id)}` }, panes.get(finished.address)!)
    await expect.poll(look, { intervals: [500] }).toEqual(['older', other].sort())

    // No page of the app is open: its agent ended, and only the next push can tell.
    await page.goto('about:blank')
    await push({ title: 'Asks', tag: other, about: { at: 3, kind: 'needs-you', terminal: unread.address } })
    expect(await shown()).toEqual(['older', other].sort())
    terminals.splice(1, 1)
    core.event({ type: 'removed', terminal: unread.address })
    await expect.poll(async () => { await push({ title: 'New', tag: 'new' }); return shown() }).toEqual(['new', 'older'])
  } finally {
    await core.stop()
  }
})

test('a task\'s update closes once read in its sheet, not from the board nor for a later one', async ({ page, context }) => {
  const core = await startCore(() => undefined, async (dir) => {
    for (const d of ['tasks', 'workflows']) await mkdir(join(dir, 'projects', d), { recursive: true })
    await writeFile(join(dir, 'projects/pm.json'), JSON.stringify({ enabled: true }))
    await writeFile(join(dir, 'projects/projects.json'), JSON.stringify({ projects: [{ key: 'DEMO', name: 'Demo', machine: '', path: '/workspace/demo', addedAt: 1 }] }))
    await writeFile(join(dir, 'projects/workflows/DEMO.json'), JSON.stringify(common))
    await writeFile(join(dir, 'projects/tasks/DEMO-1.json'), JSON.stringify({ id: 'DEMO-1', project: 'DEMO', title: 'Draft', description: '', type: 'feature-split', state: 'done', createdAt: 1,
      step: { at: 2, started: true, done: true, since: Date.now(), proofs: {}, rounds: {} }, log: [{ at: Date.now(), by: 'engine', text: 'done' }], planTick: { at: 7, skipped: 'docs/plan.md has local changes' } }))
  })
  try {
    await context.grantPermissions(['notifications'], { origin: core.url })
    await page.clock.install()
    await core.open(page, '/#/board')
    await page.evaluate(() => navigator.serviceWorker.ready)
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker')
    const look = async () => { await page.clock.fastForward(10_000); return shownBy(worker) }
    const missed = (of: string) => pushTo(worker, { title: 'DEMO-1: plan lines not ticked', tag: 'pm-plan-DEMO-1', about: { at: 1, kind: 'plan', of } })
    await missed('7')
    await expect(page.getByText('Draft').first()).toBeVisible()
    for (let i = 0; i < 3; i++) expect(await look()).toEqual(['pm-plan-DEMO-1'])
    await page.evaluate(() => { location.hash = '#/board?task=DEMO-1' })
    await expect(page.getByTestId('task-plan-missed')).toHaveText('Plan lines not ticked: docs/plan.md has local changes')
    await expect.poll(look, { intervals: [500] }).toEqual([])
    await missed('8')
    for (let i = 0; i < 3; i++) expect(await look()).toEqual(['pm-plan-DEMO-1'])
  } finally {
    await core.stop()
  }
})
