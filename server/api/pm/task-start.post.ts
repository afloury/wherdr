// { id, machine?, anyway? }: starts the task's worker, on `machine` (a key its project
// allows) for a task that never started, else where placement puts it; a
// started task goes back to its own. Answers with the task: 'working', or
// 'waiting' with the reason it could not start, or 'todo' behind a started task
// that touches its files (sameFiles), unless `anyway`, or behind the project's start limit;
// when it fits no machine now, `memory` says so (also in the task's log).
import { coreAdminDeps } from '../../utils/coreAdminDeps'
import { startTask } from '../../utils/pmLaunch'
import { forgetMemory } from '../../utils/pmMemory'
import { goesTo, placeFor } from '../../utils/pmPlace'
import { pmStore } from '../../utils/pmStore'
import { startQueuedRevive } from '../../utils/pmRelease'
import { publicTask } from '../../../shared/pm/run'

export default defineApi(async (event, body) => {
  const deps = { ...coreAdminDeps(), store: pmStore(), origin: getRequestURL(event).origin }
  const before = await deps.store.task(body.id)
  if (before?.startWait?.kind === 'revive') return { task: publicTask(await startQueuedRevive(deps, before) ?? (await deps.store.task(body.id))!) }
  const asked = typeof body.machine === 'string' ? body.machine : undefined
  const { on, short } = before && before.state !== 'working' ? goesTo(await placeFor(deps, before, { asked })) : { on: undefined, short: undefined }
  let task = await startTask(deps, body.id, { by: 'user', on: on ?? asked, ...(body.anyway === true ? { anyway: true } : {}) })
  if (task.state === 'todo' && task.held) return { task: publicTask(task), memory: task.held }
  if (on !== undefined) forgetMemory(on)
  if (body.anyway === true && before?.sameFiles && task.state === 'working') task = await deps.store.logTask(task, 'user', `started anyway, beside ${before.sameFiles} (same files)`)
  if (short && task.state === 'working') task = await deps.store.logTask(task, 'user', `${short}: started anyway, as the user asked`)
  return { task: publicTask(task), ...(short ? { memory: `${short}: started anyway` } : {}) }
})
