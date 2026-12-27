// The notification type of an agent that ended its turn (state.ts notifyCorePane).
import type { NotificationEvent } from '../../shared/notificationRules'
import { LABEL } from '../../shared/pm/run'
import type { PmStore } from './pmStore'

export async function finishOf(store: Pick<PmStore, 'coordinators' | 'task'>, address: string, labels: Record<string, string> | undefined): Promise<NotificationEvent> {
  const id = labels?.[LABEL.task]
  if (id) return (await store.task(id).catch(() => null))?.auto ? 'scheduled' : 'task-finished'
  const c = (await store.coordinators().catch(() => [])).find(x => x.terminal === address)
  // A coordinator's turn that the user did not start: wherdr, a relay or another agent did.
  return c && c.turn?.kind !== 'user' ? 'scheduled' : 'finished'
}
