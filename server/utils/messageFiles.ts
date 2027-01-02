import { posixResolve } from '../../shared/filePaths'
import type { Pane } from '../../shared/types'
import { coreFilesMachine } from './coreFilesMachine'
import { HerdrError } from './herdr'
import { transcripts } from './state'
import { taskFileElsewhere } from './taskFiles'

// Unlike a path guessed from inline code, an explicit link names exactly one
// file. Resolve it before the written-file checks so an out-of-policy cwd can
// never cause a second interpretation relative to home. The query has already
// been decoded; do not decode percent signs in the filename again.
export async function messageFileSource(pane: Pane, query: Record<string, unknown>) {
  const name = query.path
  if (typeof name !== 'string' || !name || name.length > 1024 || /[\0\r\n]/.test(name)) throw new HerdrError('not_found', 'File not found')
  // Only a task path written explicitly can select another machine. A relative
  // path belongs to the agent, even when it resolves into a task folder.
  if (name.startsWith('/') || name.startsWith('~/')) {
    const own = await coreFilesMachine(pane.machine)
    const task = await taskFileElsewhere(own, name)
    return { m: task?.machine ?? own, path: task?.path ?? name }
  }
  const cwd = typeof query.file === 'string' && query.file ? await transcripts.messageCwd(pane, query.file) : null
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || /[\0\r\n]/.test(cwd)) throw new HerdrError('bad_cwd', 'This agent’s folder is unknown')
  return { m: await coreFilesMachine(pane.machine), path: posixResolve(cwd, name) }
}
