// How wherdr starts Codex. Its update check at startup is off (Codex's own
// `check_for_update_on_startup` key, passed with -c: ~/.codex stays untouched),
// so that an update never ends a fresh conversation.
export const CODEX_NO_UPDATE = ['-c', 'check_for_update_on_startup=false']

// Set on a Codex terminal when Codex exited after its own version changed
// (it updated itself anyway): the terminal stays open as a shell and the
// conversation offers to restart Codex (see shared/coreState.ts).
export const CODEX_UPDATED_LABEL = 'wherdr.codex-updated'

export const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

// Before `exec claude` or `exec codex`: records the session that is about to
// start, when session cleanup is on for this machine. Only a UUID comes back
// from the helper, never shell source. Without session, its id is the
// line's "$1"; '' when it is not known. resumes: it takes up a conversation.
// A task's agent keeps the temp folder of its task. One line: it is also typed into a terminal.
export function sessionSetup(program: 'claude' | 'codex', task = '', run = '', session?: string, resumes = session === undefined) {
  return `_whd="$HOME/.cache/wherdr/session-cleanup"; if [ -f "$_whd/enabled" ] && [ -f "$_whd/launch.mjs" ] && command -v node >/dev/null && ` +
    `_who=$(node "$_whd/launch.mjs" "$$" ${program} ${quote(task)} ${quote(run)} ${session === undefined ? '"${1:-}"' : quote(session)}${resumes ? ' resumes' : ''}); then ` +
    `case "$_who" in ''|*[!0-9a-f-]*) ;; *) export WHERDR_SESSION_OWNER="$_who" PATH="$_whd/bin:$PATH"${task ? '' : ' TMPDIR="/tmp/wherdr-$_who/t"'};; esac; fi; `
}

// The shell line that runs `codex <args>`: a plain exit ends the terminal as
// before; an exit with a new Codex version leaves the label and a plain sh
// (whatever the user's shell, so that the restart line is always sh's).
export function codexLine(args: string[]): string {
  const resumes = args[0] === 'resume', session = resumes && args[1] !== '--last' ? args[1] : ''
  // In a subshell: the shell kept after an update is not part of the session.
  return `v=$(codex --version 2>/dev/null); ( ${sessionSetup('codex', '', '', session ?? '', resumes)}${['codex', ...CODEX_NO_UPDATE, ...args].map(quote).join(' ')} ); s=$?; `
    + `if [ "$(codex --version 2>/dev/null)" != "$v" ]; then hc label "$HC_TERMINAL_ID" ${CODEX_UPDATED_LABEL}=1 >/dev/null 2>&1; exec sh -i; fi; exit $s`
}

// Codex's screen or title while it installs or updates itself: not ready for a message.
export const codexInstalling = (...texts: (string | null | undefined)[]) =>
  texts.some(t => /\b(?:installing|updating)\s+codex\b/i.test(t || ''))
