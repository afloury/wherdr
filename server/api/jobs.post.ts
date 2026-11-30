// Stop one of Claude Code's background jobs through its own Background dialog (claudeJobs.ts), never a kill.
import { coreInputDeps } from '../utils/coreInput'
import { stopClaudeJob } from '../utils/claudeJobs'

export default defineApi(async (_event, b) => {
  const p = typeof b.pane_id === 'string' ? findPane(b.pane_id) : undefined
  if (!p?.coreAddress) throw new HerdrError('bad_pane', 'Pane not found')
  if (p.agent !== 'claude') throw new HerdrError('unsupported', 'Only for Claude Code')
  const jobs = await transcripts.jobs(p)
  const job = jobs.find(j => j.id === b.id)
  if (!job) throw new HerdrError('not_found', 'This job is no longer running')
  const deps = coreInputDeps()
  if (p.status === 'working' || await deps.field?.(p)) throw new HerdrError('busy', 'Claude is busy: stop the job from the Terminal tab')
  const r = await stopClaudeJob({
    keys: keys => deps.call('terminal.keys', { terminal: p.coreAddress, keys }, 10000),
    read: async () => String(await deps.screen?.(p) || ''),
  }, job, jobs.length)
  deps.refresh()
  if (r === 'busy') throw new HerdrError('busy', 'Claude is busy: stop the job from the Terminal tab')
  if (r === 'not_found') throw new HerdrError('not_found', 'Claude’s Background list does not show this job: stop it from the Terminal tab')
  return { ok: true }
})
