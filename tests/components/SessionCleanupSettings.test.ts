import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, type VueWrapper } from '@vue/test-utils'
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { readBody, setResponseStatus } from 'h3'
import SessionCleanupSettings from '~/components/SessionCleanupSettings.vue'
import type { SessionCleanup } from '#shared/sessionCleanup'

let settings: SessionCleanup
let rejectSave: boolean
let posts: Pick<SessionCleanup, 'enabled'>[]
let mounted: VueWrapper | undefined

registerEndpoint('/api/pm/session-cleanup', { method: 'GET', handler: () => settings })
registerEndpoint('/api/pm/session-cleanup', { method: 'POST', handler: async (event) => {
  const body = await readBody<Pick<SessionCleanup, 'enabled'>>(event)
  posts.push(body)
  if (rejectSave) {
    setResponseStatus(event, 400)
    return { error: 'Could not save session cleanup.' }
  }
  settings = { ...settings, enabled: body.enabled }
  return settings
} })

beforeEach(() => {
  settings = { enabled: false, kept: [] }
  rejectSave = false
  posts = []
})
afterEach(() => { mounted?.unmount(); mounted = undefined })

const toggle = '[role="switch"]'
async function mount() {
  const w = await mountSuspended(SessionCleanupSettings)
  mounted = w
  await vi.waitFor(() => expect(w.findAll(toggle)).toHaveLength(1))
  return w
}

describe('SessionCleanupSettings', () => {
  it('shows one off switch and omits Kept when nothing was kept', async () => {
    const w = await mount()
    expect(w.text()).toMatch(/session cleanup/i)
    expect(w.text()).toContain('Clean up when sessions end')
    expect(w.get(toggle).attributes('aria-checked')).toBe('false')
    expect(w.text()).not.toMatch(/kept/i)
    expect(posts).toEqual([])
  })

  it('turns cleanup on when the switch is clicked', async () => {
    const w = await mount()
    await w.get(toggle).trigger('click')
    await vi.waitFor(() => expect(posts).toEqual([{ enabled: true }]))
    await vi.waitFor(() => expect(w.get(toggle).attributes('aria-checked')).toBe('true'))
  })

  it('loads the saved switch and shows each kept checkout with its machine and reason', async () => {
    settings = { enabled: true, kept: [
      { machine: 'Laptop', name: 'shop/search', reason: 'Open pull request' },
      { machine: 'Desktop', name: 'site/nav', reason: 'Uncommitted changes' },
    ] }
    const w = await mount()
    expect(w.get(toggle).attributes('aria-checked')).toBe('true')
    expect(w.text()).toMatch(/kept/i)
    for (const { machine, name, reason } of settings.kept) {
      expect(w.text()).toContain(machine)
      expect(w.text()).toContain(name)
      expect(w.text()).toContain(reason)
    }
  })

  it('keeps the saved switch on when turning cleanup off fails', async () => {
    settings.enabled = true
    rejectSave = true
    const w = await mount()
    expect(w.get(toggle).attributes('aria-checked')).toBe('true')
    await w.get(toggle).trigger('click')
    await vi.waitFor(() => expect(posts).toEqual([{ enabled: false }]))
    await flushPromises()
    expect(w.get(toggle).attributes('aria-checked')).toBe('true')
  })
})
