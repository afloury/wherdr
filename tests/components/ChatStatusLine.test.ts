// WHR-634: with exactly one job in the background, the status line names it by its description.
import { afterEach, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import ChatStatusLine from '~/components/ChatStatusLine.vue'

const { api } = vi.hoisted(() => ({ api: vi.fn() }))
mockNuxtImport('api', () => api)
afterEach(() => { api.mockReset() })

it('names the one described job, and keeps the count without a description', async () => {
  let job: object = { id: 'b1', kind: 'shell', command: 'sleep 15; gh pr view 1', title: 'Wait for smoke on the PR', lines: [], startedAt: null }
  api.mockImplementation(async () => ({ jobs: [job] }))
  const background = ref('1 shell')
  const get = () => ({ typing: false, calm: true, jobs: true, background: background.value, text: `${background.value} running in the background` })
  const w = await mountSuspended(ChatStatusLine, { props: { get, paneId: 'w1:p1' } })
  await flushPromises()
  await vi.waitFor(() => expect(w.find('.chat-status-name').text()).toBe('Wait for smoke on the PR'))
  expect(w.text()).toBe('Wait for smoke on the PR running in the background')

  job = { id: 'b2', kind: 'shell', command: 'npm test', lines: [], startedAt: null }
  background.value = '1 task'
  await vi.waitFor(() => expect(w.text()).toBe('1 task running in the background'))
  expect(w.find('.chat-status-name').exists()).toBe(false)
}, 60_000)
