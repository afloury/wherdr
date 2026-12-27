// One tap on an agent's permission request: the agent's screen
// is read again and its prompt's own Yes or No option is chosen through
// herdr-core, as when the user answers in the agent's terminal.
import { askText, type Task } from '../../shared/pm/run'
import type { Choices } from '../../shared/types'
import type { CoreAdminDeps } from './coreCreate'
import { keysFor, opencodeAllowLit } from './choices'
import { asksTrust, readCoreScreen } from './coreScreen'
import { HerdrError } from './herdr'
import type { PmStore } from './pmStore'
import { opencodeAt, permitOpencode } from './opencodeApi'

// The keys that pick Yes (allow) or No (deny); No falls back to Esc, which
// Claude and Codex both read as a refusal. null: no permission prompt shown.
export function permissionKeys(choices: Choices | null, allow: boolean): string[] | null {
  if (!choices?.options.length) return null
  const i = choices.options.findIndex(o => (allow ? /^(yes|allow|approve)\b/i : /^(no|deny|reject)\b/i).test(o.label.trim()))
  return i >= 0 ? keysFor(choices, i) : allow ? null : ['esc']
}

const CHANGED = 'The agent\'s permission request changed: open the agent'

// A command as written, its spaces collapsed and a leading "$ " left out, to compare whole.
const commandOf = (s: string) => s.replace(/\s+/g, ' ').trim().replace(/^\$ /, '')
// The command the task's wait names, whole ("approve Bash: npm test" → "npm test"). undefined: none named.
function askedCommand(task: Pick<Task, 'waiting' | 'waitKind'>): string | undefined {
  const m = task.waitKind === 'permission' ? /^approve [^:\n]+:\s*([\s\S]+)/i.exec(task.waiting ?? '') : null
  return m ? commandOf(m[1]!) || undefined : undefined
}
// An Allow goes only to a prompt known to be the one the task names: the same whole command,
// or a folder trust prompt for a wait that names none. Anything else (another command, one cut
// short, a prompt whose command cannot be read) is refused: the user answers in the agent.
export function allowsSame(choices: Choices | null, text: string, named: string | undefined): boolean {
  const shown = choices?.detail?.command
  if (shown) return !!named && commandOf(shown) === named
  return !named && asksTrust(text)
}

// `paint`: a terminal's colored screen (corePaint), for a prompt whose cursor only shows in color.
// asked: the request as the user saw it (askText): answered or another one asked since, refused as stale.
export async function answerPermission(deps: CoreAdminDeps & { store: PmStore, paint?: (terminal: string) => Promise<string> }, id: unknown, allow: unknown, asked?: unknown) {
  const { store } = deps
  const task = await store.task(id)
  if (!task) throw new HerdrError('not_found', 'Unknown task')
  if (typeof asked === 'string' && (task.waitKind !== 'permission' || asked !== askText(task))) throw new HerdrError('stale', CHANGED)
  const run = (await store.runs()).find(r => r.id === task.run)
  if (!run?.terminal || run.state === 'ended') throw new HerdrError('not_found', 'The task\'s agent is not running')
  // An OpenCode wherdr started: the request the task shows, through its local API (the screen if that does not answer).
  const api = run.program === 'opencode' && task.waitAsk ? opencodeAt(run.terminal) : undefined
  const sent = api && await permitOpencode(api, allow === true, task.waitAsk!)
  if (sent === false) throw new HerdrError('stale', CHANGED)
  if (!sent) await answerOnScreen(deps, run.terminal, run.program, allow === true, askedCommand(task))
  const saved = task.waitKind === 'permission' ? { ...task, state: 'working' as const, waiting: undefined, waitKind: undefined, waitAsk: undefined } : task
  return store.logTask(saved, 'user', allow === true ? 'allowed the agent\'s permission request' : 'denied the agent\'s permission request')
}

// command: what the task's wait names (askedCommand): an Allow on a prompt not known to be that one is refused (allowsSame).
async function answerOnScreen(deps: CoreAdminDeps & { paint?: (terminal: string) => Promise<string> }, terminal: string, program: string, allow: boolean, command?: string) {
  // The screen only (lines: 0), as every Claude screen read: herdr-core does not answer a history read of a Claude terminal.
  const text = String((await deps.call<{ text?: string }>('terminal.read', { terminal, lines: 0 }, 3000))?.text || '')
  const choices = readCoreScreen(text, program, 'blocked').choices
  const keys = permissionKeys(choices, allow)
  if (keys && allow && !allowsSame(choices, text, command)) throw new HerdrError('stale', CHANGED)
  // OpenCode's Allow once is Enter on the highlighted button: only while that is still the first one.
  if (keys && allow && choices?.unseenCursor && !(deps.paint && opencodeAllowLit(await deps.paint(terminal).catch(() => '')))) {
    throw new HerdrError('stale', 'The selection moved in the agent\'s terminal: answer there')
  }
  if (!keys) throw new HerdrError('stale', 'No permission prompt on the agent\'s screen: open the agent')
  await deps.call('terminal.keys', { terminal, keys }, 10000)
}
