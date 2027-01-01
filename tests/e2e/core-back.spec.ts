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

// Two agents of one space, in one tab.
async function pair(seed?: (data: string) => Promise<void>) {
  const terminals = ['review-agent', 'build-agent'].map((name, i) => ({
    ...fixture.inventory.terminals[0]!, address: `host-a/t${i + 7}`, name, labels: { 'herdr.space': 'sp1', 'herdr.tab': 'tbA' } }))
  return startCore(call =>
    call.method === 'terminal.list' ? { ...fixture.inventory, terminals }
    : call.method === 'doc.get' ? { value: call.params.on ? null : { spaces: [{ id: 'sp1', name: 'Demo', folder: '/workspace/demo', tabs: [{ id: 'tbA', name: 'Main' }] }] }, version: 1 }
    : undefined, seed)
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
async function project(data: string) {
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
}
const task = (seed?: (data: string) => Promise<void>) => startCore(() => undefined, async (data) => {
  await seed?.(data)
  await project(data)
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

// Settings › Phone › Back goes to Home, with the header arrow and the gesture.
const homeOn = (data: string) => writeFile(join(data, 'settings.json'), JSON.stringify({ v: 1, settings: { homeBack: '1' } }))
const board = (page: Page) => page.getByTestId('board')
async function openBoard(page: Page) {
  await notify(page, '/#/board')
  await expect(board(page)).toBeVisible()
}
// The setting came from the server, as on any of the user's devices.
async function openOn(page: Page, core: Awaited<ReturnType<typeof pair>>) {
  await core.open(page)
  await page.waitForFunction(() => localStorage.getItem('homeBack') === '1')
  await expect(home(page)).toBeVisible()
}
// Home as the app's first entry: one more Back leaves the app, never to a page just left.
async function expectFirstHome(page: Page) {
  await expect(home(page)).toBeVisible()
  await expect(page).toHaveURL(/#\/$/)
  expect(await page.evaluate(() => history.state.back)).toBeNull()
}

for (const way of ['arrow', 'gesture'] as const) {
  const goBack = async (page: Page) => {
    if (way === 'gesture') return void await page.goBack()
    await page.waitForTimeout(320) // a second touch within 300 ms is ignored
    await page.getByRole('button', { name: 'Back', exact: true }).tap()
  }

  test(`Back goes to Home, ${way}: turned on in Settings, from a conversation and the Board however reached`, async ({ page }) => {
    const core = await pair(project)
    try {
      await core.open(page)
      await openPair(page)
      const conversation = new URL(page.url()).hash
      await goBack(page)
      await expect(identity(page)).toContainText('review-agent') // off: the previous page
      await goBack(page)
      await expect(home(page)).toBeVisible()

      await notify(page, '/#/settings?section=phone')
      const toggle = page.getByRole('switch', { name: /^Back goes to Home/ })
      await expect(toggle).not.toBeChecked()
      await toggle.tap()
      await expect(toggle).toBeChecked()
      await expect.poll(async () => (await page.request.get(`${core.url}/api/settings`)).text()).toContain('"homeBack":"1"')

      // The Board from Settings, then Settings from the Board: only the Board goes Home.
      await openBoard(page)
      await goBack(page)
      await expectFirstHome(page)
      await openBoard(page)
      await notify(page, '/#/settings')
      await expect(page.locator('#settings')).toBeVisible()
      await goBack(page)
      await expect(board(page)).toBeVisible()
      await goBack(page)
      await expectFirstHome(page)

      // A conversation from another one, then from the Board by a link the browser follows.
      await openPair(page)
      await goBack(page)
      await expectFirstHome(page)
      await openBoard(page)
      await page.evaluate((hash) => { location.hash = hash }, conversation)
      await expect(identity(page)).toContainText('build-agent')
      await page.reload()
      await expect(identity(page)).toContainText('build-agent')
      await goBack(page)
      await expectFirstHome(page)

      // A notification that starts the app.
      const cold = await page.context().newPage()
      await core.open(cold, `/${conversation}`)
      await expect(identity(cold)).toContainText('build-agent')
      await goBack(cold)
      await expectFirstHome(cold)
    } finally {
      await core.stop()
    }
  })

  test(`Back goes to Home, ${way}: what is open on top closes first`, async ({ page }) => {
    const core = await task(homeOn)
    try {
      await openOn(page, core)
      const sheet = page.getByTestId('task-sheet')
      await notify(page, '/#/board?task=WH-3')
      await page.getByTestId('shot').first().tap()
      await expect(page.locator('.lightbox')).toBeVisible()
      await page.goBack()
      await expect(page.locator('.lightbox')).toBeHidden()
      await expect(sheet).toBeVisible()
      await page.goBack()
      await expect(sheet).toHaveCount(0)
      await expect(board(page)).toBeVisible()
      await goBack(page)
      await expectFirstHome(page)

      // A task opened from its card.
      await openBoard(page)
      await page.locator('#board [data-task="WH-3"]').tap()
      await expect(sheet).toBeVisible()
      await windowEntry(page, 1)
      await page.goBack()
      await expect(sheet).toHaveCount(0)
      await expect(board(page)).toBeVisible()
      await windowEntry(page, 0)
      await goBack(page)
      await expectFirstHome(page)

      // Add a task, from a link the app follows, then one the browser does.
      for (const native of [false, true]) {
        await openBoard(page)
        if (native) await page.evaluate(() => { location.hash = '#/board?add=1' })
        else await notify(page, '/#/board?add=1')
        await expect(page.getByTestId('add-task')).toBeVisible()
        await windowEntry(page, 1)
        await expect(page).toHaveURL(/#\/board$/)
        await page.goBack()
        await expect(page.getByTestId('add-task')).toBeHidden()
        await windowEntry(page, 0)
        await expect(board(page)).toBeVisible()
        await goBack(page)
        await expectFirstHome(page)
      }
    } finally {
      await core.stop()
    }
  })

  test(`Back goes to Home, ${way}: closing a pane and the tab overview still go where they say`, async ({ page }) => {
    const core = await pair(async (data) => { await homeOn(data); await project(data) })
    try {
      await openOn(page, core)
      // The overview, one of its conversations, then Tab overview: a step back to it.
      const tab = async () => ((await (await page.request.get(`${core.url}/api/state`)).json()) as { panes: { tab: string }[] }).panes[0]?.tab
      await expect.poll(tab).toBeTruthy()
      const plan = `/#/t/${encodeURIComponent((await tab())!)}`
      const overview = page.locator('#tabview')
      await openBoard(page)
      await notify(page, plan)
      await overview.locator('.plan-cell').first().tap()
      await identity(page).tap()
      await page.getByRole('dialog').getByRole('button', { name: /Tab overview/ }).tap()
      await expect(overview).toBeVisible()
      await expect(page).toHaveURL(core.url + plan)
      await goBack(page)
      await expect(board(page)).toBeVisible()
      await goBack(page)
      await expectFirstHome(page)

      // The second agent, opened from the first, is closed: a step back to the first.
      const first = await openPair(page)
      await identity(page).tap()
      await page.getByRole('dialog').getByRole('button', { name: /^Close this/ }).tap()
      await page.getByRole('dialog').getByRole('button', { name: 'Close conversation' }).tap()
      await expect(identity(page)).toContainText('review-agent')
      await expect(page).toHaveURL(first)
      await goBack(page)
      await expectFirstHome(page)
      await page.goBack()
      await expect(page).toHaveURL('about:blank')
    } finally {
      await core.stop()
    }
  })
}

test('with Back goes to Home off, Back closes a task opened from its card, and Add a task opened from a link, then leaves the Board', async ({ page }) => {
  const core = await task()
  try {
    await core.open(page)
    await expect(home(page)).toBeVisible()
    await openBoard(page)
    await page.locator('#board [data-task="WH-3"]').tap()
    await expect(page.getByTestId('task-sheet')).toBeVisible()
    await windowEntry(page, 1)
    await page.goBack()
    await expect(page.getByTestId('task-sheet')).toHaveCount(0)
    await expect(board(page)).toBeVisible()
    await page.goBack()
    await expect(home(page)).toBeVisible()

    await notify(page, '/#/board?add=1')
    await expect(page.getByTestId('add-task')).toBeVisible()
    await windowEntry(page, 1)
    await expect(page).toHaveURL(/#\/board$/)
    await page.goBack()
    await expect(page.getByTestId('add-task')).toBeHidden()
    await windowEntry(page, 0)
    await page.goBack()
    await expect(home(page)).toBeVisible()
  } finally {
    await core.stop()
  }
})

test('a Board opened by a direct link: Back goes Home with Back goes to Home on, and leaves the app with it off', async ({ context }) => {
  const core = await task()
  const outside = 'data:text/html,<title>Outside</title>'
  const cold = async (path: string) => {
    const page = await context.newPage()
    await page.goto(outside)
    await core.open(page, path)
    await expect(board(page)).toBeVisible()
    return page
  }
  const on = (page: Page) => page.waitForFunction(() => localStorage.getItem('homeBack') === '1')
  const expectHomeThenOutside = async (page: Page) => {
    await page.goBack()
    await expectFirstHome(page)
    await page.goBack()
    await expect(page).toHaveURL(outside)
    await page.close()
  }
  try {
    const off = await cold('/#/board')
    await off.goBack()
    await expect(off).toHaveURL(outside)
    await off.close()

    // The setting reaches this device after the start, a window open over the Board:
    // turned on in another tab.
    const late = await cold('/#/board')
    await late.getByTestId('board-add').tap()
    await windowEntry(late, 1)
    const settings = await context.newPage()
    await core.open(settings, '/#/settings?section=phone')
    await settings.getByRole('switch', { name: /^Back goes to Home/ }).tap()
    await expect.poll(async () => (await settings.request.get(`${core.url}/api/settings`)).text()).toContain('"homeBack":"1"')
    await settings.close()
    await on(late)
    await late.goBack()
    await expect(late.getByTestId('add-task')).toBeHidden()
    await late.waitForFunction(() => history.state?.back === '/')
    await expectHomeThenOutside(late)

    // The server has it, this device not yet; then a start that knows it.
    for (const known of [false, true]) {
      const page = await context.newPage()
      if (!known) await page.addInitScript(() => { if (!sessionStorage.getItem('started')) { localStorage.removeItem('homeBack'); sessionStorage.setItem('started', '1') } })
      await page.goto(outside)
      await core.open(page, '/#/board')
      await expect(board(page)).toBeVisible()
      await on(page)
      await expectHomeThenOutside(page)
    }

    const linked = await cold('/#/board?task=WH-3')
    await expect(linked.getByTestId('task-sheet')).toBeVisible()
    await linked.reload()
    await expect(linked.getByTestId('task-sheet')).toBeVisible()
    await linked.goBack()
    await expect(linked.getByTestId('task-sheet')).toHaveCount(0)
    await expect(board(linked)).toBeVisible()
    await expectHomeThenOutside(linked)
  } finally {
    await core.stop()
  }
})
