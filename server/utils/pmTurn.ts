// A start the engine makes for one turn of a task (its step, state, stop and run, as read):
// the task's writes go through only while that turn holds, so a stop or a skip saved meanwhile wins.
import { movingNow } from '../../shared/pm/move'
import type { Task } from '../../shared/pm/run'
import type { PmStore } from './pmStore'

// The task's step, state, stop and run are still those a copy read before its awaits; not on the move since.
export const sameTurn = (fresh: Task, read: Task) => !movingNow(fresh) && JSON.stringify(fresh.step) === JSON.stringify(read.step)
  && fresh.state === read.state && fresh.stopped?.at === read.stopped?.at && fresh.run === read.run

export class TurnMoved extends Error {}
// store: the same one, its writes of this task refused (TurnMoved) once the turn is another's.
export interface Turn { store: PmStore, holds: () => Promise<boolean> }

export function holdTurn(store: PmStore, read: Task): Turn {
  let own = read // as this turn wrote it last
  const write = async (t: Task, log?: { by: string, text: string }) => {
    const saved = await store.updateTask(t.id, x => (sameTurn(x, own) ? { ...t, log: x.log } : null), log)
    if (!saved) throw new TurnMoved(`${t.id} moved on meanwhile`)
    return own = saved
  }
  return {
    store: { ...store, saveTask: t => (t.id === read.id ? write(t) : store.saveTask(t)), logTask: (t, by, text) => (t.id === read.id ? write(t, { by, text }) : store.logTask(t, by, text)) },
    holds: async () => { const now = await store.task(read.id); return !!now && sameTurn(now, own) },
  }
}
