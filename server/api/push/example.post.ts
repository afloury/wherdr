// Send example, under each type of Settings › Notifications: one made-up notification
// to every device, whatever its switch and Do not disturb say. Only from a signed-in device:
// with the app lock off, nobody is.
import { NEED, notificationCopy } from '../../../shared/notificationCopy'
import { NOTIFICATION_EVENTS, type NotificationEvent } from '../../../shared/notificationRules'
import { decisionsPush, type Decision } from '../../../shared/pm/decisions'
import { HerdrError } from '../../utils/herdr'
import { auth, defineApi, reqOf } from '../../utils/http'
import { agentNotificationTitle, pushSendExample, readSubs } from '../../utils/push'

const task = 'DEMO-43', title = 'Update the demo dashboard'
const decision = (d: Pick<Decision, 'group' | 'text'> & Partial<Decision>) =>
  decisionsPush([{ id: 'example', project: 'DEMO', task, title, at: 0, ...d }], new Set())!
const finished = (agent: string, conversation: string, detailed: ReturnType<typeof notificationCopy>) =>
  ({ ...agentNotificationTitle('done', `laptop · ${agent}`), body: `demo · ${conversation}`, detailed })
const stopped = 'Stopped by the coordinator: waits for a decision'
const EXAMPLES: Record<NotificationEvent, Parameters<typeof pushSendExample>[1]> = {
  'ask': decision({ group: 'agent', text: 'Which port should it use?' }),
  'review': decision({ group: 'step', text: 'Look at the screenshots, then merge' }),
  'stuck': decision({ group: 'stopped', text: stopped, need: NEED.stopped, why: stopped }),
  'finished': finished('Claude', 'Demo conversation', notificationCopy('Demo conversation', NEED.finished, 'Claude · laptop · demo')),
  'task-finished': finished('Codex', title, notificationCopy(task, NEED.worker, title)),
  'scheduled': finished('Codex', title, notificationCopy(task, NEED.automation, title)),
}

// Once per type while it is sent, then for REPEAT_MS.
const REPEAT_MS = 30_000
const nextAt = new Map<NotificationEvent, number>()

export default defineApi(async (event, body) => {
  if (!auth.session(reqOf(event))) throw new HerdrError('locked', 'Only a signed-in device can send examples: turn on the app lock in Settings › Security')
  const type = NOTIFICATION_EVENTS.find(e => e === body?.type)
  if (!type) throw new HerdrError('bad_input', 'Invalid notification type')
  if ((nextAt.get(type) ?? 0) > Date.now()) throw new HerdrError('rate_limited', 'This example was just sent: wait a moment')
  nextAt.set(type, Infinity)
  try {
    const sent = await pushSendExample(type, EXAMPLES[type])
    return { sent, devices: (await readSubs()).length }
  } finally { nextAt.set(type, Date.now() + REPEAT_MS) }
})
