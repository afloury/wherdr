// What a notification says: who it is about, then what is needed, as one line a
// lock screen can show. Sent only with Detailed titles on (server/utils/push.ts).
import { askedLines } from './askedLines'

// One line of plain text: no terminal sequence, icon glyph or bold mark.
const plain = (text: string) => text
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g, '')
  .replace(/[\p{Co}\p{Cf}]|\*\*/gu, '')
  .replace(/[\p{Cc}\s]+/gu, ' ').trim()
const firstLine = (text: string) => text.split(/[\r\n]+/).map(plain).find(Boolean) ?? ''
const limit = (text: string, n: number) => text.length <= n ? text : `${text.slice(0, n - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…`

// Tells a credential from the word that follows in a sentence ("Which token: the API one?").
const secretLike = (value: string) => /^[A-Za-z0-9+=]{20,}$/.test(value)
  || (value.length >= 6 && !/^\d+-[a-z]+$/i.test(value) && (/[\d$#@^&*+=]/.test(value) || /[a-z][A-Z].*[a-z][A-Z]/.test(value)))

const LINK = /(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.)[^\s<>"'`()[\]]*[^\s<>"'`()[\].?!,:;]/gi

// Links, paths and credentials stay in the app. "and/or" or "12/31" is no path: one starts
// at a root (/, ~/, ./, ../, a drive) or has a dotted name in it (src/app.ts, example.com/demo).
const masked = (text: string) => text
  .replace(/(["'`])(?:[a-z]:\\|\\\\|(?:~|\.{1,2})?\/)[^"'`]+\1/gi, '[path]')
  .replace(LINK, '[link]')
  .replace(/(?<![\p{L}\p{M}\p{N}\p{Sc}_%*)\]/])(?:[a-z]:\\|\\\\|(?:~|\.{1,2})?\/)[^\s<>"'`()[\]]*[^\s<>"'`()[\].?!,:;]/giu, '[path]')
  .replace(/(?<![\p{L}\p{M}\p{N}_.@%+~/-])[\p{L}\p{M}\p{N}_.@%+~-]+(?:\/[\p{L}\p{M}\p{N}_.@%+~-]+)+(?<!\.)/gu, words => /\.\p{L}/u.test(words) ? '[path]' : words)
  .replace(/\b(authorization["']?\s*[:=]\s*["']?)?(?:bearer|basic)\s+([\w.~+/=-]+)/gi, (all, header: string | undefined, value: string) => header || secretLike(value) ? `${header ?? ''}[credential]` : all)
  .replace(/\b[\w-]*(?:(?:api|access|secret|private)[_ -]?key|access[_ -]?token|token|password|passwd|secret)(\s*=\s*|["']?\s*:\s*)("[^"]*"|'[^']*'|[^\s,;?!]+)/gi, (all, sign: string, value: string) => sign.trim() !== ':' || secretLike(value.replace(/^(["'])(.*)\1$/, '$2')) ? '[credential]' : all)
  .replace(/\b(?:sk[-_][\w-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_\w+|AKIA[A-Z0-9]{16})\b/g, '[credential]')

// Said as is by the real notifications and by the examples of Settings.
export const NEED = { stopped: 'Stopped, continue?', finished: 'Finished', worker: 'Worker finished', automation: 'Automation finished' } as const

export function notificationCopy(who: string, need: string, more = ''): { title: string, body: string } {
  const name = limit(masked(plain(who)), 72)
  return { title: `${name ? `${name}: ` : ''}${limit(masked(firstLine(need)), 96)}`, body: limit(masked(firstLine(more)), 140) }
}

// The question an agent's message asks: its first card's, else its last line with one; '' if none.
export function askedQuestion(message: string): string {
  const card = askedLines(message)[0]
  return (card && questionIn(card)) || questionIn(message.replace(/^[ \t]*```[\s\S]*?(?:^[ \t]*```|$(?![\s\S]))/gm, ''))
}
function questionIn(text: string) {
  for (const raw of text.split(/[\r\n]+/).reverse()) {
    const line = plain(raw).replace(LINK, '[link]')
    if (/^choices ["“]/.test(line)) continue
    // A card's question, apart from its options.
    const quoted = /^["“]((?:\\.|[^\\”"])+)["”]\s*\|/.exec(line)?.[1]
    if (quoted) return quoted.replace(/\\"/g, '"')
    // Not the one of an address ("example.com/demo?ref=faq").
    const end = line.search(/\?(?![\p{L}\p{N}_=&%])(?!.*\?(?![\p{L}\p{N}_=&%]))/u)
    // Without the sentences before it on its line.
    if (end >= 0) return line.slice(0, end + 1).replace(/^.*[.!]\s+/, '').replace(/^[->#*\s]+/, '')
  }
  return ''
}

// "Allow `npm test`?": a known harmless command whole, any other by its program only.
export function askedCommand(command = ''): string {
  const line = firstLine(command), program = /^[a-z][\w.-]{0,23}(?=\s|$)/i.exec(line)?.[0]
  if (!program) return 'Needs a permission'
  const shown = /^(?:(?:npm|pnpm|yarn|bun) (?:test|build|lint|typecheck)|git (?:status|diff|log))(?=\s|$)/.exec(line)?.[0] ?? program
  return `Allow \`${shown}${shown === command.trim() ? '' : ' …'}\`?`
}
