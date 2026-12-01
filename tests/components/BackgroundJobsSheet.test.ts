// The Background jobs sheet on a slow first read (WHR-631): a note, then an error with Try again.
import { afterEach, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import BackgroundJobsSheet from '~/components/BackgroundJobsSheet.vue'

const stubs = { AppSheet: { template: '<section><slot /></section>' } }

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('says it is reading a slow conversation, gives up with Try again, and shows the jobs once read', async () => {
  vi.useFakeTimers()
  const deadline = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
  let answer = false
  vi.stubGlobal('fetch', vi.fn((path: string, opts?: RequestInit) => {
    if (!path.startsWith('/api/jobs?')) return Promise.resolve(Response.json({}))
    if (answer) return Promise.resolve(Response.json({ jobs: [{ id: 'b1', kind: 'shell', command: 'npm run dev', lines: ['ready'], startedAt: null }] }))
    return new Promise<Response>((_resolve, reject) => opts?.signal?.addEventListener('abort', () => reject(opts.signal!.reason), { once: true }))
  }))
  const w = await mountSuspended(BackgroundJobsSheet, { props: { paneId: 'w1:p1', open: true }, global: { stubs } })
  try {
    expect(w.text()).not.toContain('Reading the conversation…')
    await vi.advanceTimersByTimeAsync(1500)
    expect(w.text()).toContain('Reading the conversation…')

    deadline.abort(new DOMException('signal timed out', 'TimeoutError'))
    await flushPromises()
    expect(w.text()).toContain('Reading the conversation took too long.')
    expect(w.text()).not.toContain('Reading the conversation…')

    answer = true
    await w.findAll('button').find(b => b.text() === 'Try again')!.trigger('click')
    await flushPromises()
    expect(w.text()).toContain('npm run dev')
    expect(w.text()).not.toContain('too long')
  } finally { w.unmount() }
})
