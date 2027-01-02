import { posix } from 'node:path'
import { rootTerminals, type CoreAppDoc } from '../../../shared/coreLayout'
import type { IdleRoot } from './context'
import type { CoreInventory } from '../../../shared/coreInventory'
import { underRoot } from '../../../shared/pm/cleanup'
import type { PmLaunchDeps } from '../pmLaunch'
import { pathTerminalRefusal } from '../pmRebuildable'

export async function terminalPids(deps: Pick<PmLaunchDeps, 'call'>, on: string | undefined) {
  const list = await deps.call<CoreInventory>('terminal.list', { all: true }, 8000)
  if (!Array.isArray(list.terminals) || (on && !list.machines?.some(m => m.name === on && m.state === 'connected'))) throw new Error('Terminal inventory unavailable')
  return list.terminals.flatMap(t => {
    if (t.state === 'finished' || t.state === 'lost' || !(on ? t.address.startsWith(`${on}/`) : !t.address.includes('/'))) return []
    return t.pid && Number.isSafeInteger(t.pid) && t.pid > 1 ? [t.pid] : []
  })
}

// Unlike Home, cleanup cannot fall back to cached spaces or folder grouping
// when a machine's herdr-app document is unreadable. A null value is no doc.
export async function activityRefusal(deps: Pick<PmLaunchDeps, 'call' | 'store'>, on: string | undefined, machine: string, path: string, workspace?: string, root?: IdleRoot): Promise<string | undefined> {
  const unknown = 'Could not check agents, terminals and workspaces'
  if (!posix.isAbsolute(path)) return unknown
  const dir = posix.resolve(path)
  const inside = (folder: string) => {
    if (!posix.isAbsolute(folder)) throw new Error('Unknown folder')
    const resolved = posix.resolve(folder)
    return resolved === dir || underRoot(resolved, dir)
  }
  try {
    const related = (await deps.store.runs()).filter(run => {
      if (run.machine !== machine) return false
      return inside(run.worktree) || run.context?.some(c => inside(c.dir))
    })
    if (related.some(run => run.state !== 'ended')) return 'An agent run is using this folder'
    const terminal = await pathTerminalRefusal(deps, on, dir, related, undefined, workspace, root)
    if (terminal) return terminal
    const doc = await deps.call<{ value: CoreAppDoc | null }>('doc.get', { name: 'herdr-app', ...(on ? { on } : {}) }, 8000)
    if (doc.value === null) return
    if (!Array.isArray(doc.value.spaces)) return unknown
    for (const space of doc.value.spaces) {
      if (!space.id) return unknown
      if (space.folder == null) continue
      if (space.id === workspace && posix.resolve(space.folder) === dir) {
        if (!space.tabs?.length) continue
        if (root && space.tabs.length === 1 && space.tabs[0]?.id === root.tab) {
          const terminals = rootTerminals(space.tabs[0].root)
          if (terminals.length === 1 && terminals[0] === root.terminal) continue
        }
      }
      if (inside(space.folder)) return 'A workspace uses this folder'
    }
  } catch { return unknown }
}
