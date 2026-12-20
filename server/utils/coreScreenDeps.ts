// Wiring of coreScreen / coreChoose to the running server (state, transcripts).
import { coreCall } from './core'
import { createCoreScreens } from './coreScreen'
import { coreInputDeps } from './coreInput'
import type { CoreChooseDeps } from './coreChoose'
import { corePaint, type CoreDraftDeps } from './coreDraft'
import { wakeCorePoll } from './state'
import { cachedQuotas } from './quotas'

let screens: ReturnType<typeof createCoreScreens> | null = null
// One pending wake at a time: every unconfirmed screen is read by that poll.
let wakeTimer: ReturnType<typeof setTimeout> | null = null
export function coreScreens() {
  return screens ||= createCoreScreens({
    call: (method, params, timeout) => coreCall(process.env.HC_SOCKET || '', method, params, timeout),
    viewed: id => isShown(id),
    asked: p => transcripts.pendingClaudeQuestions(p),
    pending: p => transcripts.pendingTool(p),
    colors: p => corePaint(process.env.HC_SOCKET || '', p.coreAddress || ''),
    quotas: cachedQuotas,
    wake: (ms) => { wakeTimer ??= setTimeout(() => { wakeTimer = null; wakeCorePoll() }, ms) },
  })
}

export function coreChooseDeps(): CoreChooseDeps {
  const s = coreScreens()
  const base = coreInputDeps()
  return { ...base, refresh: () => { for (const p of base.panes()) s.forget(p.id); base.refresh() }, read: p => s.fresh(p), colors: p => corePaint(process.env.HC_SOCKET || '', p.coreAddress || ''), asked: p => transcripts.pendingClaudeQuestions(p), pending: p => transcripts.pendingTool(p) }
}

export function coreDraftDeps(): CoreDraftDeps {
  return { ...coreChooseDeps(), colors: p => corePaint(process.env.HC_SOCKET || '', p.coreAddress || '') }
}
