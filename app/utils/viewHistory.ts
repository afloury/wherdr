// Detail routes share the same policy for header back and native browser back.
export function isDetailRoute(path: string): boolean {
  return path.startsWith('/a/') || path.startsWith('/t/')
}

export function internalBack(back: unknown): back is string {
  return typeof back === 'string' && back.startsWith('/') && !back.startsWith('//')
}

// The depth of a window's history entry above its page (useSheetBack.ts).
export const SHEET_KEY = 'wherdrSheet'

// A tab restored by the browser can keep its entry's state without the entries
// it tells about: going back to them would do nothing, or leave the app. The
// Navigation API counts only this app's entries; without it, all of the tab's.
export function reachableState(state: Record<string, unknown> | null) {
  const { navigation } = window as { navigation?: { currentEntry?: { index: number } | null } }
  const behind = navigation?.currentEntry?.index ?? history.length - 1
  const depth = Number(state?.[SHEET_KEY] ?? 0)
  if (!state || behind > depth) return state
  return { ...state, back: null, [SHEET_KEY]: behind < depth ? 0 : depth }
}

// Last conversation or pane opened on this device: where the board's back
// goes when it was opened with no in-app place behind it (link, reload).
export const LAST_VIEW_KEY = 'lastView'

// exists: whether that pane/tab is still there, undefined while not known yet
// (cold start: go at once, the view shows its own loading or gone state).
export function lastViewBack(last: unknown, exists: (path: string) => boolean | undefined): string {
  if (typeof last !== 'string' || !isDetailRoute(last) || !internalBack(last)) return '/'
  return exists(last) === false ? '/' : last
}
