// Claude Code's background jobs (WHR-625): what its footer only counts ("· 1 shell"),
// read from its transcript, their output from the files Claude Code writes them to,
// and Stop through its own Background dialog.
//
// Transcript (Claude Code 2.1.x), one JSON line each:
//   assistant tool_use Bash { command, run_in_background } / Agent { description } / Monitor
//   its tool_result: "Command running in background with ID: b1x. Output is being written to: <dir>/tasks/b1x.output."
//                    "Async agent launched successfully. … agentId: a1x … output_file: <dir>/tasks/a1x.output"
//                    "Monitor started (task b2x, …"
//   a "!" command sent to the background (ctrl+b): <bash-input>cmd</bash-input>, then
//                    <bash-stdout>Command was manually backgrounded by user with ID: b3x. Output is being written to: …
//   its end:         <task-notification><task-id>b1x</task-id>…<status>completed|failed|killed|stopped</status>
// A shell's or a monitor's output file is its plain output; an agent's is its own transcript.
import type { BackgroundJob } from '../../shared/types'
import type { MachineFs } from './fsx'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any
export interface ParsedJob extends Omit<BackgroundJob, 'lines'> { file: string | null }

const STARTED = /with ID: ([\w-]+)\. Output is being written to: (\S+?\.output)/
const AGENT = /agentId: ([\w-]+)[\s\S]*?output_file: (\S+?\.output)/
const MONITOR = /^Monitor started \(task ([\w-]+)/
const ENDED = /<task-id>([\w-]+)<\/task-id>[\s\S]*?<status>([a-z_]+)<\/status>/
const BASH_INPUT = /^<bash-input>([\s\S]*)<\/bash-input>$/
const MARKS = ['tool_use', 'with ID:', 'agentId:', 'Monitor started', '<task-id>', '<bash-input>']

const textOf = (c: Json): string => typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => typeof p === 'string' ? p : p?.text ?? textOf(p?.content)).join('\n') : ''
const tsOf = (d: Json) => { const t = Date.parse(d?.timestamp); return Number.isFinite(t) ? t : null }
// Only a file named after the job, in a tasks folder: never a path the transcript could point elsewhere.
const safeFile = (id: string, file: string) => (file.startsWith('/') && file.endsWith(`/tasks/${id}.output`) && !file.includes('/../') ? file : null)

/** Pure: the jobs still running, newest first, from transcript lines (JSONL). */
export function parseClaudeJobs(lines: string[]): ParsedJob[] {
  const calls = new Map<string, { name: string, input: Json }>()
  const jobs = new Map<string, ParsedJob>()
  let bashInput = ''
  const add = (id: string, kind: BackgroundJob['kind'], command: string, file: string | null, at: number | null) => {
    jobs.delete(id)
    jobs.set(id, { id, kind, command: command.trim(), file: file && safeFile(id, file), startedAt: at })
  }
  for (const line of lines) {
    if (!MARKS.some(m => line.includes(m))) continue
    let d: Json
    try { d = JSON.parse(line) } catch { continue }
    const ended = ENDED.exec(d.type === 'queue-operation' ? String(d.content || '') : textOf(d.message?.content))
    if (ended) { jobs.delete(ended[1]!); continue }
    const content = d.message?.content
    if (d.type === 'assistant' && Array.isArray(content)) {
      for (const p of content) if (p?.type === 'tool_use' && p.id) calls.set(p.id, { name: String(p.name || ''), input: p.input || {} })
      continue
    }
    if (d.type !== 'user') continue
    if (typeof content === 'string') {
      const b = BASH_INPUT.exec(content.trim())
      if (b) { bashInput = b[1]!; continue }
      const m = STARTED.exec(content)
      if (m && content.includes('<bash-stdout>')) add(m[1]!, 'shell', bashInput, m[2]!, tsOf(d))
      continue
    }
    if (!Array.isArray(content)) continue
    for (const p of content) {
      if (p?.type !== 'tool_result') continue
      const call = calls.get(p.tool_use_id)
      const input = call?.input || {}
      const text = textOf(p.content)
      let m: RegExpExecArray | null
      if ((m = AGENT.exec(text))) add(m[1]!, 'agent', String(input.description || input.prompt || ''), m[2]!, tsOf(d))
      else if ((m = STARTED.exec(text))) add(m[1]!, 'shell', String(input.command || input.description || ''), m[2]!, tsOf(d))
      else if ((m = MONITOR.exec(text.trim()))) add(m[1]!, 'monitor', String(input.description || input.command || ''), null, tsOf(d))
      // Stopped by Claude itself (TaskStop, KillShell): gone once the call answered.
      else if (/^(?:TaskStop|KillShell)$/.test(call?.name || '') && !p.is_error) jobs.delete(String(input.task_id || input.shell_id || ''))
    }
  }
  // A monitor's output sits next to the others' (same session folder).
  const dir = [...jobs.values()].find(j => j.file)?.file?.replace(/[^/]+$/, '')
  for (const j of jobs.values()) if (!j.file && dir) j.file = `${dir}${j.id}.output`
  return [...jobs.values()].reverse()
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g
export const JOB_LINES = 12

/** Pure: the last lines a shell printed (its output file's end; the first line may be cut). */
export function shellTail(text: string, cut: boolean, max = JOB_LINES): string[] {
  const lines = text.replace(ANSI, '').split('\n').map(l => (l.split('\r').filter(Boolean).pop() ?? '').trimEnd())
  if (cut) lines.shift()
  while (lines.length && !lines[lines.length - 1]) lines.pop()
  return lines.slice(-max)
}

/** Pure: what a background agent did last, from the end of its transcript: its words and its tool calls. */
export function agentTail(text: string, cut: boolean, max = JOB_LINES): string[] {
  const lines = text.split('\n')
  if (cut) lines.shift()
  const out: string[] = []
  for (const line of lines) {
    if (!line.includes('"assistant"')) continue
    let d: Json
    try { d = JSON.parse(line) } catch { continue }
    if (d.type !== 'assistant' || !Array.isArray(d.message?.content)) continue
    for (const p of d.message.content) {
      if (p?.type === 'text') out.push(...String(p.text || '').split('\n').map(l => l.trimEnd()).filter(Boolean))
      else if (p?.type === 'tool_use') {
        const i = p.input || {}
        const arg = String(i.command || i.description || i.file_path || i.pattern || i.url || '').split('\n')[0]!
        out.push(`${p.name}${arg ? ` ${arg}` : ''}`)
      }
    }
  }
  return out.slice(-max)
}

const TRANSCRIPT_BYTES = 2 * 1024 * 1024
const OUTPUT_BYTES = 16 * 1024
const MAX_JOBS = 8
async function tail(fs: MachineFs, file: string, bytes: number): Promise<{ text: string, cut: boolean } | null> {
  const st = await fs.stat(file).catch(() => null)
  if (!st?.isFile) return null
  const start = Math.max(0, st.size - bytes)
  return { text: (await fs.read(file, start, st.size - start)).toString('utf8'), cut: start > 0 }
}

/** The running jobs of a Claude Code conversation file, with their latest output. */
export async function readClaudeJobs(fs: MachineFs, transcript: string): Promise<BackgroundJob[]> {
  const t = await tail(fs, transcript, TRANSCRIPT_BYTES)
  if (!t) return []
  const lines = t.text.split('\n')
  if (t.cut) lines.shift()
  return Promise.all(parseClaudeJobs(lines).slice(0, MAX_JOBS).map(async ({ file, ...j }) => {
    const out = file ? await tail(fs, file, j.kind === 'agent' ? 8 * OUTPUT_BYTES : OUTPUT_BYTES).catch(() => null) : null
    return { ...j, lines: out ? (j.kind === 'agent' ? agentTail : shellTail)(out.text, out.cut) : [] }
  }))
}

// ---------------------------------------------------------------- Stop
// Through Claude Code's own Background dialog, never a kill of the process:
//   ↓ (the footer's "· 1 shell · ↓ to manage" becomes "enter to view tasks"), Enter:
//   one job: its details ("Command:  sleep 400", "← to go back · x to stop · …"), x stops it and closes;
//   several: a list, newest first ("❯ ● sleep 400   running"), ↓ moves, x stops the selected row, Esc closes.
export interface StopDeps {
  keys: (keys: string[]) => Promise<unknown>
  read: () => Promise<string>
  sleep?: (ms: number) => Promise<void>
}
export type StopResult = 'stopped' | 'not_found' | 'busy'
const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
/** Pure: does a row or a title of Claude's dialog name this job ("long comma…" is cut)? */
export function namesJob(shown: string, job: { command: string }): boolean {
  const s = norm(shown).replace(/\s*…$/, '')
  const c = norm(job.command)
  return !!s && !!c && (shown.trim().endsWith('…') ? c.startsWith(s) : c === s)
}
const lastLines = (screen: string, n: number) => screen.trimEnd().split('\n').slice(-n).map(l => l.trimEnd())
/** Pure: the dialog's selected job, or null when it is not open. */
export function dialogSelection(screen: string): { detail: boolean, text: string } | null {
  const lines = lastLines(screen, 40)
  if (!lines.some(l => /\bx to stop\b/.test(l))) return null
  const cmd = lines.map(l => /^\s*Command:\s+(.*)$/.exec(l)).find(Boolean)
  if (cmd) return { detail: true, text: cmd[1]! }
  const row = lines.map(l => /^\s*❯ [●○◐◯•] (.*?)(?:\s{2,}\S+)?$/.exec(l)).find(Boolean)
  return row ? { detail: false, text: row[1]! } : null
}

// Still open (after x, a list whose selected row is gone shows only "↑/↓ to navigate · Esc to close").
const dialogOpen = (screen: string) => lastLines(screen, 3).some(l => /\bEsc to close\b/.test(l))

export async function stopClaudeJob(deps: StopDeps, job: { command: string }, count: number): Promise<StopResult> {
  const sleep = deps.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)))
  const step = async (k: string[]) => { await deps.keys(k); await sleep(400); return deps.read() }
  // Only from Claude at rest with its footer offering the jobs: never into a turn or a typed field.
  if (!lastLines(await deps.read(), 4).some(l => /↓ to manage/.test(l))) return 'busy'
  if (!lastLines(await step(['down']), 4).some(l => /enter to view tasks/.test(l))) { await deps.keys(['esc']); return 'busy' }
  let screen = await step(['enter'])
  for (let i = 0; i <= count; i++) {
    const sel = dialogSelection(screen)
    if (!sel) break
    if (namesJob(sel.text, job)) {
      if (dialogOpen(await step(['x']))) await deps.keys(['esc'])
      return 'stopped'
    }
    if (sel.detail) break
    screen = await step(['down'])
  }
  if (dialogOpen(screen)) await deps.keys(['esc'])
  return 'not_found'
}
