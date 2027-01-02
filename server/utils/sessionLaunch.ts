import { sessionSetup } from '../../shared/codexLaunch'
import type { Run } from '../../shared/pm/run'
import { shq } from './fsx'

type Owner = Pick<Run, 'id' | 'task' | 'session'>

// The start of an agent's launch line, up to its own arguments. prefix is the
// whole quoted command, a named agent's fixed options included. Where session
// cleanup is off or not installed, the line runs the command as it is.
export function withSessionOwner(program: string, prefix: string, { run, session = '', resumes }: { run?: Owner, session?: string | null, resumes?: boolean } = {}) {
  if (program === 'claude' || program === 'codex')
    return `${sessionSetup(program, run?.task, run?.id, session ?? undefined, resumes)}exec ${prefix}`
  if (program !== 'omp') return `exec ${prefix}`
  // omp tells its sub-agents apart itself: an extension keeps the records.
  return `_whd="$HOME/.cache/wherdr/session-cleanup" _whx=; if [ -f "$_whd/enabled" ] && [ -f "$_whd/extension.mjs" ]; then ` +
    `export WHERDR_OMP_PID="$$" WHERDR_OMP_TASK=${shq(run?.task ?? '')} WHERDR_OMP_RUN=${shq(run?.id ?? '')}; _whx="--extension=$_whd/extension.mjs"; fi; ` +
    `exec ${prefix} \${_whx:+"$_whx"}`
}

// A task's agent. restoring: herdr-core runs the line later, with the
// conversation's id as "$1". A Codex run has an id only when it takes one up.
export const sessionOwner = (run: Owner, restoring = false) => (program: string, prefix: string) =>
  withSessionOwner(program, prefix, { run, session: restoring ? null : run.session, resumes: restoring || (program === 'codex' && !!run.session) })
