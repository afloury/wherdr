// herdr-core's Program Resume Protocol (OSC 7577): a kept terminal whose program
// reported how to resume itself is started again with that command, in its
// folder, after a reboot, a crash or a core stop, with no client connected.
// Claude Code and Codex do not report it, so the launch line of a worker whose
// conversation id is known does, just before it execs the agent:
//
//   ESC ] 7577 ; pid=<pid>:time=<unix seconds>:argv=<b64>,<b64>…:cwd=<b64>:mac=<hex> BEL
//
// mac: the SHA-256, in lowercase hex, of everything before `:mac=`, then `:`,
// then the terminal's OSC7577_TOKEN. Only a core that resumes sets that token
// (and only with a private state folder), so the line reports nothing elsewhere,
// and it marks its terminal kept (hc keep) only when it reported.
// pid=$$: the shell, which becomes the agent through exec: the record lives as
// long as the agent, and goes when it exits on its own (an exit is final).
// time: within a minute of the core's clock. argv: standard base64 of each word.
import { LABEL, type LabelledTerminal, type Run } from './run'

// The resume line, kept in the terminal's environment: herdr-core starts a lost
// terminal again with the environment it was started with, so the resumed shell
// finds it and runs it, which reports itself again (after each resume the core
// waits for a new report).
export const RESUME_VAR = 'WHERDR_RESUME'
export const RESUME_ARGV = ['sh', '-c', `eval "$${RESUME_VAR}"`]
// herdr-core reads at most 8192 bytes per report.
const LIMIT = 8192

const b64 = (s: string) => btoa(String.fromCodePoint(...new TextEncoder().encode(s)))

// The shell words that report RESUME_ARGV in `cwd`, then keep the terminal;
// undefined when the report could not be read (a control character, too long).
export function reportLine(cwd: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (!cwd.startsWith('/') || /[\u0000-\u001f\u007f]/.test(cwd)) return
  const body = `argv=${RESUME_ARGV.map(b64).join(',')}:cwd=${b64(cwd)}`
  // `\x1b]7577;` + pid, time, mac and BEL: well under 120 bytes.
  if (body.length + 120 > LIMIT) return
  return `if [ -n "\${OSC7577_TOKEN:-}" ]; then r="pid=$$:time=$(date +%s):${body}"; `
    + `m=$(printf '%s:%s' "$r" "$OSC7577_TOKEN" | { sha256sum 2>/dev/null || shasum -a 256 2>/dev/null; } | cut -c1-64); `
    + `case "$m" in *[!0-9a-f]*|'') ;; *) [ \${#m} -eq 64 ] && printf '\\033]7577;%s:mac=%s\\007' "$r" "$m" && hc keep "$HC_TERMINAL_ID" >/dev/null 2>&1;; esac; fi; unset r m`
}

// A worker herdr-core can resume: one whose conversation id is known at its
// start (Claude's pinned --session-id; Codex's only when wherdr resumes it).
export const resumable = (run: Pick<Run, 'program' | 'session'>) => !!run.session && (run.program === 'claude' || run.program === 'codex')

// The launch line and environment of a resumable worker on a core that resumes:
// `start` is run now, `resume` by herdr-core after a loss. Both report first.
export function withResume(setup: string, start: string, resume: string, cwd: string) {
  const report = reportLine(cwd)
  if (!report) return
  return { line: `${setup}; ${report}; ${start}`, env: { [RESUME_VAR]: `${setup}; ${report}; ${resume}` } }
}

// The worker's terminal, live again on its core after the incident that ended its
// run: herdr-core resumed it (a kept terminal). The engine takes it back and starts none.
export const resumedByCore = (worker: Pick<Run, 'id'>, terminals: LabelledTerminal[], install: string) =>
  terminals.find(x => x.labels?.[LABEL.install] === install && x.labels[LABEL.run] === worker.id && x.state !== 'finished')
