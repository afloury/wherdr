import type { Pane } from '../../shared/types'
import { turnLine, type Turn } from '../../shared/pm/turn'
import { t, tl } from './i18n'

// A live request takes precedence over the task's last poll. A sibling's
// status is not permission to show its preview, question or error text.
export function paneTurnCopy(pane: Pane, turn?: Turn) {
  if (pane.wait === 'permission' || pane.prompt?.detail) return tl(turnLine({ kind: 'permission' }))
  if (pane.wait === 'auth' || pane.screen?.kind === 'login') return tl(turnLine({ kind: 'auth' }))
  if (pane.wait === 'question' || pane.prompt || pane.pendingPrompt) return tl(turnLine({ kind: 'question' }))
  if (turn) return tl(turnLine(turn))
  if (pane.screen?.kind === 'trust') return t('Trust requested: check folder')
  if (pane.restart?.phase === 'failed') return t('Restart failed: open agent')
  if (pane.error) return t('Agent error: open chat')
  return t('User action needed: open chat')
}
