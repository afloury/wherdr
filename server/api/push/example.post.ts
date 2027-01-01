// Send example, under each type of Settings › Notifications: one made-up notification
// to every device, whatever its switch and Do not disturb say.
import { NEED, notificationCopy } from '../../../shared/notificationCopy'
import { NOTIFICATION_EVENTS, type NotificationEvent } from '../../../shared/notificationRules'
import { HerdrError } from '../../utils/herdr'
import { pushSendExample, readSubs } from '../../utils/push'

const task = 'DEMO-43', title = 'Update the demo dashboard'
const EXAMPLES: Record<NotificationEvent, [who: string, need: string, more: string]> = {
  'ask': [task, 'Which port should it use?', title],
  'review': [task, 'Look at the screenshots, then merge', title],
  'stuck': [task, NEED.stopped, 'Stopped by the coordinator: waits for a decision'],
  'finished': ['Demo conversation', NEED.finished, 'Claude · laptop'],
  'task-finished': [task, NEED.worker, title],
  'scheduled': [task, NEED.automation, title],
}

// Once per type while it is sent, then for REPEAT_MS.
const REPEAT_MS = 30_000
const nextAt = new Map<NotificationEvent, number>()

export default defineApi(async (_event, body) => {
  const type = NOTIFICATION_EVENTS.find(e => e === body?.type)
  if (!type) throw new HerdrError('bad_input', 'Invalid notification type')
  if ((nextAt.get(type) ?? 0) > Date.now()) throw new HerdrError('rate_limited', 'This example was just sent: wait a moment')
  nextAt.set(type, Infinity)
  try {
    const sent = await pushSendExample(type, notificationCopy(...EXAMPLES[type]))
    return { sent, devices: (await readSubs()).length }
  } finally { nextAt.set(type, Date.now() + REPEAT_MS) }
})
