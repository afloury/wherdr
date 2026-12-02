import { userMessageTo } from '../utils/pmCoordinator'
import { pmStore } from '../utils/pmStore'
import { keepPastes } from '../utils/pastes'
import { userWrote } from '../utils/pmTalk'

// The user's message. To a project coordinator, it also starts a user turn
// (what --user-said and template edit need), noted before it is sent; to
// Alfred, with the home tab open (tab: a note scope, all for every machine).
// Codex installing or updating itself: the message waits on the server and is
// typed once Codex is ready (coreHeld.ts). Codex stopped by its update: refused
// ("Not sent"), the conversation offers to restart it first.
export default defineApi(async (_event, b) => {
  const deps = coreInputDeps()
  const p = deps.pane(String(b.pane_id))
  const text = typeof b.text === 'string' ? b.text : ''
  if (p?.stopped && text.trim()) throw new HerdrError('agent_stopped', 'Codex exited after updating itself: restart it, then send again.')
  // Already typed (a Retry after a lost answer): answered as sent (delivered.ts).
  if (typeof b.client_id === 'string' && deliveredMemory().has(b.client_id)) return { ok: true, started: null, delivered: true }
  if (p?.installing && p.coreAddress && text.trim()) {
    // Checked here, not when typed: the held send goes with `force` (state.ts).
    if (!(p.queued || []).some(q => q.id === b.client_id)) checkRepeat(deliveredMemory(), p.coreAddress, text, b.force, p.queued)
    keepPastes(text, b.pastes)
    const queued = heldMessages.hold(p, text, b.client_id)
    deps.refresh()
    return { ok: true, queued }
  }
  if (text.trim()) userWrote(p?.coreAddress)
  if (text.trim()) await userMessageTo(pmStore(), p?.coreAddress, text, b.tab).catch(() => {})
  return coreSend(deps, b)
})
