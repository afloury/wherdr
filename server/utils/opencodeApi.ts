// OpenCode's local API, for the task workers and reviewers wherdr starts with it
// (agentLine's --port, agentEnv's password). Each run gets a random port and a
// random password, kept here in memory only: never in the run record, the
// launch line, a log or the board. Reached on the run's machine with curl,
// which reads the password from its standard input (never an argument, seen by ps).
import { randomBytes, randomInt } from 'node:crypto'

export interface OpencodeAccess { port: number, password: string }
// The user name OpenCode's basic auth expects (OPENCODE_SERVER_USERNAME, set at launch too).
export const OPENCODE_USER = 'opencode'

const access = new Map<string, OpencodeAccess>() // run id → its API
// A new run's port and password. A port taken meanwhile makes OpenCode exit at
// once: the launch's second attempt (a new run id) draws another.
export function newOpencodeAccess(runId: string): OpencodeAccess {
  const a = { port: randomInt(20000, 60000), password: randomBytes(24).toString('base64url') }
  access.set(runId, a)
  return a
}
export const opencodeAccess = (runId: string) => access.get(runId)
export const forgetOpencodeAccess = (runId: string) => void access.delete(runId)

// $1 method, $2 port, $3 path; curl's config (user, body) on stdin.
export const CURL_SCRIPT = `curl -sS --fail --max-time 5 -K - -X "$1" -H 'content-type: application/json' "http://127.0.0.1:$2$3"`
const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
export const curlConfig = (a: OpencodeAccess, body?: unknown) =>
  [`user = ${q(`${OPENCODE_USER}:${a.password}`)}`, ...(body === undefined ? [] : [`data = ${q(JSON.stringify(body))}`])].join('\n') + '\n'

// machine.exec on the run's machine (pmLaunch's exec, bound to it).
export type Exec = (script: string, args: string[], input?: string) => Promise<{ code: number | null, out: string }>

// The parsed answer, or undefined (not listening yet, refused, not JSON).
export async function opencodeRequest<T>(exec: Exec, a: OpencodeAccess, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T | undefined> {
  const r = await exec(CURL_SCRIPT, [method, String(a.port), path], curlConfig(a, body)).catch(() => undefined)
  if (r?.code !== 0) return undefined
  try { return JSON.parse(r.out) as T } catch { return undefined }
}

interface SessionRow { id: string, directory?: string, parentID?: string, time?: { created?: number } }
// The conversation a run opened: the newest top-level session of its worktree
// created since it started (the project's list holds the other worktrees' too).
export function runSession(rows: SessionRow[] | undefined, worktree: string, since: number): string | undefined {
  return (rows ?? []).filter(s => s.directory === worktree && !s.parentID && (s.time?.created ?? 0) >= since - 5000)
    .sort((x, y) => (y.time?.created ?? 0) - (x.time?.created ?? 0))[0]?.id
}

// Finds the session a run's --prompt opened, asking every few seconds for a
// minute, and hands it to save (the run's record: a later resume takes it up with --session).
export async function trackOpencodeSession(exec: Exec, run: { id: string, worktree: string, startedAt: number }, save: (session: string) => Promise<unknown>, tries = 20, everyMs = 3000) {
  for (let i = 0; i < tries; i++) {
    const a = opencodeAccess(run.id)
    if (!a) return
    const id = runSession(await opencodeRequest<SessionRow[]>(exec, a, 'GET', '/session'), run.worktree, run.startedAt)
    if (id) return void await save(id)
    await new Promise(r => setTimeout(r, everyMs))
  }
}
