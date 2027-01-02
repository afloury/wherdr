// The notifications this device shows (`alerts`: their tag and what each tells about): which
// are over, in the same order, for the app to close them (app/utils/openAlerts.ts).
import { ABOUT_ALERTS_MAX, isShownAlert } from '../../../shared/alertAbout'
import { alertsOver, taskRead } from '../../utils/alertsOver'
import { openDecisions } from '../../utils/pmDecisions'
import { pmStore } from '../../utils/pmStore'
import { alertAgent, alertScreen, askedSince, lastRead, terminalGone } from '../../utils/state'

export default defineApi(async (_event, b) => {
  // The body may be any JSON, null too.
  if (!Array.isArray(b?.alerts) || b.alerts.length > ABOUT_ALERTS_MAX || !b.alerts.every(isShownAlert)) throw new HerdrError('bad_input', 'Invalid notifications')
  const store = pmStore()
  return { over: await alertsOver(b.alerts, {
    agent: alertAgent, screen: alertScreen, askedSince, readAt: lastRead, gone: terminalGone, decisions: () => openDecisions(store), taskRead,
    task: async id => await store.enabled() ? store.task(id) : null,
  }) }
})
