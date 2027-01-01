import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { wherdr } from '../../shared/pm/examples'
import { fixture, startCore } from './core'

// Back after windows, a reload and a restored tab. Only a browser has the real
// history stack, the order of its popstate listeners and a reload.
const back = (page: Page) => page.locator('#btnBack')
const identity = (page: Page) => page.getByRole('button', { name: /^Panes and tabs,/ })
const home = (page: Page) => page.locator('#home')
const options = (page: Page) => page.locator('.agent-top').getByRole('button', { name: 'Options', exact: true })

// Two agents of one space.
async function pair() {
  const terminals = ['review-agent', 'build-agent'].map((name, i) => ({
    ...fixture.inventory.terminals[0]!, address: `host-a/t${i + 7}`, name, labels: { 'herdr.space': 'sp1', 'herdr.tab': 'tbA' } }))
  return startCore(call =>
    call.method === 'terminal.list' ? { ...fixture.inventory, terminals }
    : call.method === 'doc.get' ? { value: call.params.on ? null : { spaces: [{ id: 'sp1', name: 'Demo', folder: '/workspace/demo', tabs: [{ id: 'tbA', name: 'Main' }] }] }, version: 1 }
    : undefined)
}
// Home, the first agent, then the second one from the identity sheet.
async function openPair(page: Page) {
  await page.getByRole('button', { name: /review-agent/ }).first().tap()
  await expect(identity(page)).toContainText('review-agent')
  const first = page.url()
  await identity(page).tap()
  await page.getByRole('dialog').getByRole('button', { name: /build-agent/ }).tap()
  await expect(identity(page)).toContainText('build-agent')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  return first
}

// WH-3 waits for the user with a screenshot.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const task = () => startCore(() => undefined, async (data) => {
  const dir = join(data, 'projects')
  const json = (file: string, v: unknown) => writeFile(join(dir, file), JSON.stringify(v))
  for (const d of ['templates', 'tasks', 'runs', 'shots/WH-3']) await mkdir(join(dir, d), { recursive: true })
  await json('pm.json', { v: 1, enabled: true })
  await json('projects.json', { v: 1, projects: [{ key: 'WH', name: 'Demo', machine: '', path: '/workspace/demo', template: 'wherdr', base: 'main', addedAt: 1 }] })
  await json('templates/wherdr.json', wherdr)
  await writeFile(join(dir, 'shots/WH-3/0123456789a1.png'), PNG)
  await json('tasks/WH-3.json', {
    id: 'WH-3', project: 'WH', title: 'Demo task', description: 'Demo', type: 'visual', state: 'working', createdAt: 1,
    step: { at: 4, started: true, proofs: {}, rounds: { review: 1 }, yourTurn: { reason: 'user', badge: 'Look at the screenshots, then merge' },
      shots: { work: [{ file: '0123456789a1.png', phase: 'after', at: 1 }] } },
  })
  await json('runs/r1.json', { id: 'r1', task: 'WH-3', role: 'worker', program: 'claude', model: 'm', machine: '', worktree: '/workspace/demo', branch: 'task/WH-3', instructions: '/i', terminal: fixture.inventory.terminals[0]!.address, attempt: 1, state: 'running', startedAt: 1 })
})
// The message the service worker sends on a notification tap (app.vue).
const notify = (page: Page, url: string) => page.evaluate((url) => {
  navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'navigate', url } }))
}, url)

const windowEntry = (page: Page, depth: number) => page.waitForFunction(d => (history.state?.wherdrSheet ?? 0) === d, depth)

test('Back leaves one page at a time: after windows closed by the gesture, and on a fast double tap', async ({ page }) => {
  const core = await pair()
  try {
    await core.open(page)
    const first = await openPair(page)
    await options(page).tap()
    await windowEntry(page, 1)
    await page.goBack()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await back(page).tap({ trial: true }) // the closing menu lets touches through again
    // The same point twice, with no wait for the page between the two taps.
    const box = (await back(page).boundingBox())!
    const at = [box.x + box.width / 2, box.y + box.height / 2] as const
    await page.touchscreen.tap(...at)
    await page.touchscreen.tap(...at)
    await expect(identity(page)).toContainText('review-agent')
    await expect(page).toHaveURL(first)
    // The next Back, from the page a Back just opened.
    await page.goBack()
    await expect(home(page)).toBeVisible()
  } finally {
    await core.stop()
  }
})

test('a reload with a window open: one Back leaves the page', async ({ page }) => {
  const core = await pair()
  try {
    await core.open(page)
    await page.getByRole('button', { name: /review-agent/ }).first().tap()
    await options(page).tap()
    await windowEntry(page, 1)
    await page.reload()
    await expect(identity(page)).toContainText('review-agent')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await back(page).tap()
    await expect(home(page)).toBeVisible()
  } finally {
    await core.stop()
  }
})

test('a screenshot over a task: Back closes it, then the task, also after a reload', async ({ page }) => {
  const core = await task()
  try {
    await core.open(page)
    await expect(home(page)).toBeVisible()
    const sheet = page.getByTestId('task-sheet')
    const viewer = page.locator('.lightbox')
    const openShot = async () => {
      await notify(page, '/#/board?task=WH-3')
      await page.getByTestId('shot').first().tap()
      await expect(viewer).toBeVisible()
    }
    await openShot()
    await page.goBack()
    await expect(viewer).toBeHidden()
    await expect(sheet).toBeVisible()
    await page.goBack()
    await expect(home(page)).toBeVisible()
    await expect(sheet).toHaveCount(0)

    await openShot()
    await page.reload()
    await expect(sheet).toBeVisible()
    await windowEntry(page, 0)
    await page.goBack()
    await expect(home(page)).toBeVisible()
    await expect(sheet).toHaveCount(0)
  } finally {
    await core.stop()
  }
})

test('Back from a conversation restores the task opened from a card, then the Board', async ({ page }) => {
  const core = await task()
  try {
    await core.open(page)
    await page.getByTestId('home-board').tap()
    const card = page.locator('#board [data-task="WH-3"]')
    const sheet = page.getByTestId('task-sheet')
    await card.tap()
    await sheet.getByTestId('agent-open').tap()
    await expect(back(page)).toBeVisible()
    await page.reload()
    await back(page).tap()
    await expect(sheet).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Demo task' })).toBeVisible()
    await page.goBack()
    await expect(sheet).toHaveCount(0)
    await expect(card).toBeVisible()
    await page.goBack()
    await expect(home(page)).toBeVisible()
  } finally {
    await core.stop()
  }
})

test('a native Add a task link on the Board: Back closes the form only once', async ({ page }) => {
  const core = await task()
  try {
    await core.open(page)
    await page.getByTestId('home-board').tap()
    await expect(page.locator('#board [data-task="WH-3"]')).toBeVisible()
    const from = await page.evaluate(() => history.state.position)
    await page.evaluate(() => { location.hash = '#/board?add=1' })
    const add = page.getByTestId('add-task')
    await expect(add).toBeVisible()
    await expect(page).toHaveURL(/#\/board$/)
    await windowEntry(page, 1)
    expect(await page.evaluate(() => history.state.position)).toBe(from + 1)
    await page.goBack()
    await expect(add).toBeHidden()
    await expect(page.getByTestId('board')).toBeVisible()
    await expect(page).toHaveURL(/#\/board$/)
    // The Board before the link is a separate entry with the same URL.
    await page.goBack()
    await expect.poll(() => page.evaluate(() => history.state.position)).toBe(from)
    await page.goBack()
    await expect(home(page)).toBeVisible()
  } finally {
    await core.stop()
  }
})

test('closing search on Home leaves its scroll where it is', async ({ page }) => {
  const terminals = Array.from({ length: 30 }, (_, i) => ({ ...fixture.inventory.terminals[0]!, address: `host-a/t${i}`, name: `agent ${i}` }))
  const core = await startCore(call => call.method === 'terminal.list' ? { ...fixture.inventory, terminals } : undefined)
  try {
    await core.open(page)
    const list = page.locator('#home .scroll')
    const top = () => list.evaluate(el => el.scrollTop)
    // Home left scrolled down, and found again there.
    await page.locator('#home [data-pane]').last().tap()
    await expect(home(page)).toBeHidden()
    await back(page).tap()
    await expect(home(page)).toBeVisible()
    await expect.poll(top).toBeGreaterThan(0)
    await list.evaluate(el => el.scrollTo({ top: 0, behavior: 'instant' }))
    for (const close of [() => page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).tap(), () => page.goBack()]) {
      await page.keyboard.press('Control+k')
      await windowEntry(page, 1)
      await close()
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await windowEntry(page, 0)
      expect(await top()).toBe(0)
    }
  } finally {
    await core.stop()
  }
})

test('a restored tab without the entries its state tells about: Back goes Home', async ({ context }) => {
  const core = await startCore()
  try {
    // The last one kept its window's entry and the page's under it, not the one before.
    for (const [outside, wherdrSheet, kept] of [[false, 0, false], [true, 1, false], [true, 1, true]] as const) {
      const page = await context.newPage()
      if (outside) await page.goto('data:text/html,<title>Outside</title>')
      await page.addInitScript(({ wherdrSheet, kept }) => {
        if (!location.hash) return
        const state = { current: location.hash.slice(1), position: 2, back: '/board' }
        history.replaceState(kept ? state : { ...state, wherdrSheet }, '')
        if (kept) history.pushState({ ...state, wherdrSheet }, '')
      }, { wherdrSheet, kept })
      await core.open(page, '/#/a/demo')
      await windowEntry(page, 0)
      await back(page).tap()
      await expect(home(page)).toBeVisible()
      await page.close()
    }
  } finally {
    await core.stop()
  }
})
