// A long conversation on a phone, left while reading further up: coming back, the same
// message is at the same height, though messages arrived meanwhile and the page it is
// in must be read again. Left at its end, it opens at its newest message.
// What a browser alone can tell: real layout, scroll anchoring and wheel scrolling.
import { expect, test, type Page } from '@playwright/test'
import { startCore } from './core'
import type { ChatItem } from '../../shared/types'

const words = (i: number, n: number) => Array.from({ length: n }, (_, k) => `word${(i * 7 + k) % 90}`).join(' ')
const item = (i: number): ChatItem => ({
  ...(i % 4 === 0
    ? { role: 'user', text: `Ask ${i}. ${words(i, 12)}` }
    : { role: 'assistant', text: `Reply ${i}. ${words(i, 30 + (i * 37) % 90)}\n\n- one\n- two` }),
  ts: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
} as ChatItem)
const items = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => item(from + i))

// The first message in view and its height in the window.
const place = (page: Page) => page.evaluate(() => {
  const top = document.querySelector('.chat')!.getBoundingClientRect().top
  const el = [...document.querySelectorAll('.chat [data-hit-key]')].find(e => e.getBoundingClientRect().bottom > top + 1)!
  return { n: Number(/\d+/.exec(el.textContent!)![0]), y: Math.round(el.getBoundingClientRect().top - top) }
})
// Once nothing moves any more.
async function settled(page: Page) {
  let last = ''
  await expect.poll(async () => { const now = JSON.stringify(await place(page)); const same = now === last; last = now; return same }, { intervals: [600] }).toBe(true)
  return place(page)
}
// The same message at the same height (a scroll lands on whole pixels), and still there once settled.
async function backAt(page: Page, left: { n: number, y: number }) {
  const off = (now: { n: number, y: number }) => (now.n === left.n ? String(Math.abs(now.y - left.y)) : `at message ${now.n}, not ${left.n}`)
  await expect.poll(async () => off(await place(page))).toMatch(/^[01]$/)
  expect(off(await settled(page))).toMatch(/^[01]$/)
}

test('coming back to a conversation finds the message it was left at', async ({ page }) => {
  const core = await startCore()
  let total = 400
  let older = 0
  try {
    // The last page starts at message 160; the end kept on the phone is shorter.
    await page.route(u => u.pathname === '/api/chat', async (route) => {
      const q = new URL(route.request().url()).searchParams
      if (q.get('before')) older++
      await route.fulfill({ json: q.get('before') ? { available: true, file: '/home/user/s.jsonl', start: 0, items: items(0, 160) }
        : q.get('since') === `t${total}` ? { available: true, unchanged: true }
        : { available: true, file: '/home/user/s.jsonl', token: `t${total}`, start: 1000, items: items(160, total) } })
    })
    await core.open(page)
    // Home moves while it loads: a tap on a row that just moved opens nothing.
    const open = () => expect(async () => {
      if (!await page.locator('.chat').count()) await page.getByRole('button', { name: /review-agent/ }).first().click({ timeout: 1000 })
      await expect(page.locator('.chat')).toBeVisible({ timeout: 1000 })
    }).toPass()
    const awayAndBack = async () => {
      await page.getByRole('button', { name: 'Back', exact: true }).click()
      await expect(page.locator('.chat')).toHaveCount(0)
      total += 3
      await open()
    }
    const scrollUpTo = async (n: number) => {
      const box = (await page.locator('.chat').boundingBox())!
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await expect.poll(async () => { await page.mouse.wheel(0, -900); return (await place(page)).n }, { timeout: 40_000, intervals: [60] }).toBeLessThanOrEqual(n)
      return settled(page)
    }
    await open()
    const toChat = page.getByRole('button', { name: 'Conversation', exact: true })
    if (await toChat.count() && await toChat.getAttribute('aria-pressed') === 'false') await toChat.click()
    await expect(page.getByText(/^Reply 399\./)).toBeInViewport()

    // Left at its end: back at its newest message.
    await awayAndBack()
    await expect(page.getByText(/^Reply 402\./)).toBeInViewport()

    // In the last page, above the end kept on the phone: nothing older to read.
    let left = await scrollUpTo(200)
    older = 0
    await awayAndBack()
    await backAt(page, left)
    expect(older).toBe(0)

    // In the page before the last: that page is read again, once.
    left = await scrollUpTo(90)
    older = 0
    await awayAndBack()
    await backAt(page, left)
    expect(older).toBe(1)
  } finally {
    await core.stop()
  }
})
