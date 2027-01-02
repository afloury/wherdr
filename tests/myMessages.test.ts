import { describe, expect, it } from 'vitest'
import { isMyMessage } from '../app/utils/myMessages'
import { ownSends } from '../server/utils/agentMessages'
import { createDelivered } from '../server/utils/delivered'
import { parseLines } from '../server/utils/transcripts'
import { splitWakes, wakeText, type WakeKind } from '../shared/pm/wakes'
import { taskPaths } from '../shared/pm/run'
import { DONE_CMD } from '../shared/pm/advance'
import { FIRST_REPLY, specChangedText } from '../shared/pm/coordinator'
import { loginRestartText } from '../shared/pm/recovery'
import { WORKSPACE_FIRST } from '../shared/pm/workspace'
import type { ChatItem } from '../shared/types'

const timestamp = '2026-01-01T10:00:00Z'
const omp = (content: string, more = {}) => JSON.stringify({ type: 'message', timestamp, message: { role: 'user', attribution: 'user', content, ...more } })
const user = (text: string): ChatItem => ({ role: 'user', text, ts: timestamp })
const wake = (kind: WakeKind) => wakeText({ kind, id: 'w1', coordinator: 'WEB', reasons: ['Check the board'], tries: 1, createdAt: 0 })
const interjection = '<system-notice>\nUser interjection during work: priority; re-read.\n</system-notice>\n'

describe('my messages in a conversation', () => {
  it('keeps just the human part of a Claude turn shared with wakes', () => {
    const content = `${wake('step')}\n\nShip it\n\n${wake('engine')}`
    const [item] = parseLines(JSON.stringify({ type: 'user', timestamp, message: { role: 'user', content } }), 'claude')
    expect(splitWakes(item!.text).filter(p => isMyMessage(item!, p.text)).map(p => p.text)).toEqual(['Ship it'])
    expect(isMyMessage({ ...user(wake('health')), images: 1 }, '')).toBe(true)
  })

  it('skips agent and engine input even when omp attributes it to the user', () => {
    const lines = [
      wake('autopilot'), wake('incident'), wake('engine'), wake('webhook'), 'Autopilot: Regular check-in\nBoard context: no pending replies.',
      FIRST_REPLY, WORKSPACE_FIRST, loginRestartText('worker'), `Complete this step.\n\nWhen done: ${DONE_CMD}`,
      'From Alfred: Check the queue.', 'From Alfred, for the user: Add a filter.', 'From the main coordinator: Report back.',
      'From the WEB project coordinator: Start again.', `${interjection}From the project coordinator: Fix CI.`,
      'What to do now:\n\nFrom the project coordinator: Check the tests.', specChangedText('Add a filter'),
      `Read ${taskPaths('/home/user', 'WEB-1').instructions} and follow it.`, 'From the card: Applied: Project WEB',
      'Incoming IRC message from agent `Review`:\n\nFinished.', `${interjection}<hc from="t7">Done.</hc>`,
      `${interjection}Go ahead.`, 'Do not forward this to the coordinator.', 'What does “Autopilot: wake w1” mean?',
    ].map(text => omp(text))
    lines.push(omp('Agent instructions', { attribution: 'agent' }), omp('Automated reminder', { synthetic: true }))
    const items = parseLines(lines.join('\n'), 'omp')
    expect(items.filter(item => isMyMessage(item)).map(item => item.text)).toEqual([
      `${interjection}Go ahead.`, 'Do not forward this to the coordinator.', 'What does “Autopilot: wake w1” mean?',
    ])
  })

  it('skips a parked task resume with coordinator instructions but keeps a similar user message', () => {
    const resume = [
      'You were waiting for WEB-7: the search endpoint',
      '- WEB-7 (Add search) is done.',
      'Update your branch with what you need, then go on with your task.',
      '', 'What to do now:', '', 'From the project coordinator: Wire up the search box.',
    ].join('\n')
    const question = 'You were waiting for WEB-7: can you finish the search box now?'
    const items = parseLines([omp(resume), omp(question)].join('\n'), 'omp')
    expect(items.filter(item => isMyMessage(item)).map(item => item.text)).toEqual([question])
  })

  it('distinguishes an hc send from a quoted wrapper and a receipt-backed paste of the same text', () => {
    const text = '<hc from="t7">Check CI.</hc>'
    const receipts = createDelivered(undefined, () => Date.parse(timestamp))
    receipts.record('t8', 'w-1', text)
    const items = ownSends(parseLines([omp(text), omp(text), omp(`Explain ${text}`)].join('\n'), 'omp'), receipts.to(['t8']))
    expect(items.map(item => isMyMessage(item))).toEqual([true, false, true])
    const batched = user(`${wake('health')}\n\n${text}`)
    expect(isMyMessage(batched, splitWakes(batched.text)[1]!.text)).toBe(false)
  })
})
