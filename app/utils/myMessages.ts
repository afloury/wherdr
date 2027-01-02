import { AGENT_MESSAGE, agentMessage, typedText } from '../../shared/agentMessage'
import { ALFRED, isStartPrompt } from '../../shared/pm/alfred'
import { wakeKindOf } from '../../shared/pm/wakes'
import type { ChatItem } from '../../shared/types'
import { cardNoteOf } from '../../shared/uiActions'

// The PM engine types these into the terminal like a person. Match the
// envelopes, not mentions of a coordinator, a CI failure or a task in prose.
// Keep the PM engine out of the chat bundle. Tests use its real prompts.
const DONE_CMD = 'hc label "$HC_TERMINAL_ID" wherdr.report=done'
const coordinator = /^From the (?:main|(?:\S+ )?project) coordinator:/
const launch = /^(?:Read|Review again: read) [^\n]+\/tasks\/[^/\n]+\/(?:instructions|review)\.md and follow it\./
const interjection = /^<system-notice>\s*User interjection during work[^<]*<\/system-notice>\s*/

function enginePrompt(text: string): boolean {
  if (text.startsWith('You were just started on a project with no accepted workflow yet. Follow "Your first conversation" in AGENTS.md')
    || text.startsWith('You were just started on a new workspace. Run `wherdr pm map list` now,')
    || launch.test(text)) return true
  // A revived worker gets the hand-off rather than the original launch line.
  if (text.startsWith('Your agent had ended, and the engine started it again:')
    || (text.startsWith('This task was moved from ') && text.includes('another machine: you go on there, in the same conversation.'))
    || (text.startsWith('This task was being moved to ') && text.includes('it goes on here, where you left it.'))
    || text.startsWith('Your coordinator paused this task to free room on ')
    || (text.startsWith('This task was stopped by ') && text.includes('\nIt goes on now. Read '))
    || (text.startsWith('You were waiting for ') && /\nUpdate your branch with what you need, then go on with your task\.(?:$|\n\nWhat to do now:\n\n)/.test(text))
    || text.startsWith('Your login was renewed and you were restarted. Continue where you stopped: ')
    || ((text.startsWith('You were interrupted (') || text.startsWith('Your agent was no longer running while your task was under way,'))
      && text.includes('Check git status and continue where you left off; your instructions are in '))) return true
  // Step hand-offs, report corrections and the engine's merge/CI nudges.
  return text.includes(`\n\nWhen done: ${DONE_CMD}`) || text.startsWith(`Commit your work, then run ${DONE_CMD}`)
    || (text.startsWith('Refused: ') && /(?:nothing (?:needs )?to change|something to change|both would wait forever)/.test(text))
    || text.endsWith('or the repository you need something from.') || text.endsWith('is already done: update your branch with its work and go on.')
    || text.startsWith('Not understood. Say it as: hc label ') || text.endsWith(`then run ${DONE_CMD}`)
    || text.startsWith("The task's spec changed:") || text.startsWith('The user asks you to fix what blocks this task:')
    || text.startsWith("The merge dropped the user's approval:") || text.startsWith('Your step still waits for you:')
    || (text.endsWith('fix it, commit, then say you are done.') && (text.startsWith('CI failed on ') || text.startsWith('CI is still red on commit ') || text.includes('. Merge origin/')))
    || (text.includes('. Merge origin/') && text.includes(' into your branch, resolve the conflicts, commit, then '))
}

// One bubble, after splitWakes and attachment extraction, before removing a
// reply quote. A photo alone counts, even when Claude batched it with a wake.
export function isMyMessage(item: ChatItem, text = item.text): boolean {
  if (item.role !== 'user' || item.from || item.sender || item.name === AGENT_MESSAGE) return false
  if (!text) return true
  const trimmed = text.trim()
  const typed = trimmed.startsWith('<') || trimmed.startsWith('[Image #') ? typedText(trimmed).replace(interjection, '') : trimmed
  const body = typed.replace(/^What to do now:\n\n/, '')
  if (!body || wakeKindOf(body) || body.startsWith('Autopilot:') || isStartPrompt(body) || cardNoteOf(body) !== null) return false
  // A whole wrapper can survive inside a batched turn. Only the server knows
  // whether a matching wherdr send proves the user pasted it themselves.
  if (agentMessage(body)) return !!item.sentByUser
  return !coordinator.test(body) && !body.startsWith(`From ${ALFRED}:`) && !body.startsWith(`From ${ALFRED}, for the user:`)
    && !body.startsWith('Incoming IRC message from agent `') && !enginePrompt(body)
}
