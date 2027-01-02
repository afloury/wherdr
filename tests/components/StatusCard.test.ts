// The quota card an agent (Alfred) shows in a conversation: each window's
// number says it is what is left, as on Home.
import { expect, it } from 'vitest'
import { mountSuspended, registerEndpoint } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import StatusCard from '~/components/StatusCard.vue'
import { getQuery } from 'h3'

it('reads a renamed operation by id and a PR by project and number without reading the board', async () => {
  let boards = 0
  registerEndpoint('/api/pm/board', () => { boards++; return { cards: [] } })
  registerEndpoint('/api/pm/archived', e => {
    const { id, pr } = getQuery(e)
    if (pr === 'WEB#12') return { status: { title: 'PR WEB#12', state: 'merged', tone: 'ok', task: 'WEB-3', lines: ['SITE-3 · Deploy'] } }
    return { card: id === 'OLD-3' ? { id: 'WEB-3', shown: 'SITE-3', title: 'Deploy', phase: 'done', plan: [] } : null }
  })
  const w = await mountSuspended(StatusCard, { props: { kind: 'op', arg: 'old-3' } })
  await expect.poll(() => w.text()).toContain('SITE-3 · not started')
  await w.setProps({ kind: 'pr', arg: 'web#12' })
  await expect.poll(() => w.text()).toContain('merged')
  expect(boards).toBe(0)
  w.unmount()
})

it('says left next to each quota number', async () => {
  const resetsAt = Date.now() + 3600000
  registerEndpoint('/api/quotas', () => ({ claude: { at: Date.now(), five: { used: 22, resetsAt, minutes: 300 }, week: { used: 84, resetsAt, minutes: 10080 } }, codex: null }))
  const w = await mountSuspended(StatusCard, { props: { kind: 'quota', arg: 'claude' } })
  await expect.poll(async () => { await flushPromises(); return w.findAll('.status-bar > :last-child').map(e => e.text()) }).toEqual(['78 % left', '16 % left'])
})
