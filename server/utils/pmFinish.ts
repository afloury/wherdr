// What an agent that ended its turn tells the user (state.ts notifyCorePane): one
// notification type (shared/notificationRules.ts), or nothing.
import { askedLines } from '../../shared/askedLines'
import type { NotificationEvent } from '../../shared/notificationRules'
import { LABEL } from '../../shared/pm/run'
import type { CoordinatorRecord, PmStore } from './pmStore'

// On a coordinator's record. turn: the user's message (wroteAt) whose answer was told.
// asks: the questions told since the user, or Alfred or a card for them (relayedAt), last wrote.
export interface Pushed { turn?: number, relayedAt?: number, asks: string[] }
// or: what it counts as for someone who switched `event` off.
// asks: the questions it is the first to tell.
export interface Finish { event: NotificationEvent, or?: NotificationEvent, asks?: string[] }

// The user's message reached this terminal (or may have): a coordinator's next finish answers it.
// Apart from its turn (noteTurn), which is noted before the send, for what the user allows.
export async function userWroteTo(store: Pick<PmStore, 'coordinators' | 'updateCoordinator'>, terminal: string | undefined, at = Date.now()) {
  const c = terminal && (await store.coordinators()).find(x => x.terminal === terminal)
  if (c) await store.updateCoordinator(c.project, f => f.terminal === terminal ? { ...f, wroteAt: at } : null)
}

type Store = Pick<PmStore, 'coordinators' | 'updateCoordinator' | 'task'>
// said: the agent's last message.
export async function finishOf(store: Store, address: string, labels: Record<string, string> | undefined, said: () => Promise<string>): Promise<Finish | null> {
  const id = labels?.[LABEL.task]
  if (id) return { event: (await store.task(id).catch(() => null))?.auto ? 'scheduled' : 'task-finished' }
  const c = (await store.coordinators().catch(() => [])).find(x => x.terminal === address)
  if (!c) return { event: 'finished' }
  const questions = askedLines(await said().catch(() => ''))
  // What it is and what is now told, from a record of its conversation.
  const tell = (f: CoordinatorRecord) => {
    const open = f.pushed && f.pushed.turn === f.wroteAt && f.pushed.relayedAt === f.relayedAt ? f.pushed.asks : []
    const fresh = questions.filter(q => !open.includes(q))
    // One answer per message of the user (or click on its card): a turn that ends later was started by wherdr or another agent.
    const kind: NotificationEvent = f.wroteAt !== f.pushed?.turn ? 'finished' : 'scheduled'
    const finish: Finish | null = fresh.length ? { event: 'ask', or: kind, asks: fresh } : questions.length && kind === 'scheduled' ? null : { event: kind }
    return { finish, pushed: { turn: f.wroteAt, relayedAt: f.relayedAt, asks: [...open, ...fresh].slice(-20) } }
  }
  let finish: Finish | null | undefined
  await store.updateCoordinator(c.project, (f) => {
    // Its conversation replaced while its last message was read: the new one's record is left alone.
    if (f.terminal !== address) return null
    const t = tell(f)
    finish = t.finish
    return { ...f, pushed: t.pushed }
  }).catch(() => {})
  // Not saved (projects switched off, or a conversation since replaced): what the record read says;
  // nothing is noted, so no answer either.
  if (finish === undefined) {
    const t = tell(c).finish
    finish = t && (t.event === 'ask' ? { ...t, or: 'scheduled' } : { event: 'scheduled' })
  }
  return finish
}

// Questions no push told after all (switched off, muted, no device reached): told when it repeats them.
export const asksNotTold = async (store: Pick<PmStore, 'coordinators' | 'updateCoordinator'>, terminal: string, asks: string[]) => {
  const c = (await store.coordinators()).find(x => x.terminal === terminal)
  if (c) await store.updateCoordinator(c.project, f => f?.pushed ? { ...f, pushed: { ...f.pushed, asks: f.pushed.asks.filter(q => !asks.includes(q)) } } : null)
}
