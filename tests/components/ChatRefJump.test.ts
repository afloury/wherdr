// WHR-773: a sent quote taken from another conversation ("in <name>@<code>")
// opens that conversation and flashes the message it names there
// (utils/refJump.ts resolves the pane; tests/refJump.test.ts the other cases).
import { expect, it } from 'vitest'
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { useRouter } from '#app'
import ChatView from '~/components/ChatView.vue'
import { herdrState } from '~/composables/useHerdr'
import { refJump } from '~/utils/refJump'
import { messageId } from '#shared/reference'
import type { ChatItem, Pane } from '#shared/types'

const base: Pane = { id: '', workspace: 'w1', tab: 'w1:t1', tabLabel: null, agent: 'claude', name: null, label: null, status: 'idle', title: null, cwd: '/tmp/demo', agentSession: null }
const source = { ...base, id: 'w1:p1', name: 'api-review', agentSession: '1a2b3c4d-0000-4000-8000-000000000001' }
const asking = { ...base, id: 'w1:p2', agentSession: 'ffff0000-0000-4000-8000-000000000002' }
const passage = { role: 'assistant', text: 'Rate limiting is per IP, but it should be per project instead.', ts: '2026-01-01T11:37:00Z' } as ChatItem
const code = messageId({ ts: passage.ts!, text: passage.text })
const quote = { role: 'user', text: `↳ Quote point 11:37 ~${code} in api-review@1a2b3c4d : Rate limiting is per IP —\n> Rate limiting is per IP\n\nWhy?`, ts: '2026-01-01T11:40:00Z' } as ChatItem
const stubs = { global: { stubs: { UTooltip: { template: '<slot />' } } } }
const chats: Record<string, ChatItem[]> = { [source.id]: [{ role: 'user', text: 'Review the API', ts: '2026-01-01T11:30:00Z' }, passage], [asking.id]: [quote] }
registerEndpoint('/api/chat', e => ({ available: true, token: 't', file: '/tmp/demo/t.jsonl', items: chats[new URL(e.path, 'http://x').searchParams.get('pane') || ''] || [] }))

it('opens the source conversation and flashes the quoted message; a closed source stays put', async () => {
  Element.prototype.scrollIntoView ||= () => {}
  herdrState.value = { ok: true, workspaces: [], panes: [source, asking] }
  const w = await mountSuspended(ChatView, { props: { pane: asking, localQueued: [] }, ...stubs })
  try {
    await expect.poll(() => w.find('.msg-ref').exists()).toBe(true)
    expect(w.find('.msg-ref-meta').text()).toBe('11:37 · api-review')
    await w.find('.msg-ref').trigger('click')
    await expect.poll(() => useRouter().currentRoute.value.path).toBe('/a/w1:p1')
    expect(refJump.value?.pane).toBe('w1:p1')
    // The source gone: nowhere to go, nothing left pending.
    await useRouter().replace('/')
    refJump.value = null
    herdrState.value = { ok: true, workspaces: [], panes: [asking] }
    await w.find('.msg-ref').trigger('click')
    expect(useRouter().currentRoute.value.path).toBe('/')
    expect(refJump.value).toBeNull()
  } finally { w.unmount() }

  herdrState.value = { ok: true, workspaces: [], panes: [source, asking] }
  refJump.value = { pane: source.id, ref: { kind: 'point', label: '', time: '11:37', n: null, id: code, excerpt: 'Rate limiting is per IP', src: { name: 'api-review', session: '1a2b3c4d' } } }
  const s = await mountSuspended(ChatView, { props: { pane: source, localQueued: [] }, ...stubs })
  try {
    await expect.poll(() => s.find('.msg-flash').exists()).toBe(true)
    expect(s.find('.msg-flash').text()).toContain('per project instead')
    expect(refJump.value).toBeNull()
  } finally {
    s.unmount()
    herdrState.value = { ok: false, workspaces: [], panes: [] }
  }
}, 40000)
