// A task's update on screen in its sheet (app/composables/useTaskRead.ts): read, for the
// notifications other devices still show about it (over.post.ts).
import { isTaskUpdate } from '../../../shared/alertAbout'
import { noteTaskRead } from '../../utils/alertsOver'

export default defineApi(async (_event, b) => {
  const task = b?.task
  if (typeof task !== 'string' || !task || task.length > 100 || !isTaskUpdate(b)) throw new HerdrError('bad_input', 'Invalid task update')
  noteTaskRead(task, b)
  return { ok: true }
})
