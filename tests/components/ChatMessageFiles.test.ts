import { expect, it, vi } from 'vitest'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import ChatMarkdown from '~/components/ChatMarkdown.vue'

const { api } = vi.hoisted(() => ({ api: vi.fn() }))
mockNuxtImport('api', () => api)

it('loads an earlier reply from its pane once, even as the message grows', async () => {
  const html = '<img data-message-src="../../tasks/demo/a b.png" alt="Plan" width="200">'
  const dataUrl = 'data:image/png;base64,AAAA'
  api.mockReset().mockResolvedValue({ kind: 'image', dataUrl })
  const w = await mountSuspended(ChatMarkdown, { props: { pane: 'one', typing: null, html } })
  await flushPromises()
  expect(w.get('img').attributes('src')).toBe(dataUrl)
  await w.setProps({ html: html + ' next' })
  await flushPromises()
  expect(w.get('img').attributes('src')).toBe(dataUrl)
  expect(api.mock.calls.map(([url]) => url)).toEqual(['/api/files/read?from=message&pane=one&path=..%2F..%2Ftasks%2Fdemo%2Fa%20b.png'])
  w.unmount()
})

it('shows the checked refusal and opens the file without a site URL', async () => {
  api.mockReset().mockRejectedValue(new Error('Outside the allowed folders'))
  const w = await mountSuspended(ChatMarkdown, { props: { pane: 'one', typing: null, html: '<img data-message-src="../plan.png" alt="Plan">' } })
  await flushPromises()
  expect(w.text()).toContain('Outside the allowed folders')
  expect(w.find('a[href]').exists()).toBe(false)
  expect(w.get('[data-message-href]').attributes('data-message-href')).toBe('../plan.png')
  w.unmount()
})
