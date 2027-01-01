import { internalBack, LAST_VIEW_KEY, lastViewBack } from '~/utils/viewHistory'

// Phone: the second tap of a fast double tap can land on the Back button of the
// page just opened. Shared by every header, so it does not go back twice.
let lastTap = -Infinity
export function isDoubleTap(e?: MouseEvent) {
  if (!e?.detail || desk.value) return false // from the keyboard, or a computer
  const double = e.timeStamp - lastTap < 300
  lastTap = e.timeStamp
  return double
}

// lastView: with no in-app place behind, a computer reopens the last
// conversation or pane (Home's main pane is empty there); a phone keeps Home.
export function useViewBack(opts: { lastView?: boolean } = {}) {
  const router = useRouter()
  return (e?: MouseEvent) => {
    if (isDoubleTap(e)) return
    if (internalBack(history.state?.back)) { router.back(); return }
    let to = '/'
    if (opts.lastView && desk.value) {
      let last: string | null = null
      try { last = localStorage.getItem(LAST_VIEW_KEY) } catch { /* storage unavailable */ }
      to = lastViewBack(last, viewExists)
    }
    const going = router.replace(to)
    // Cold start: the view opens at once; once the state says it is gone,
    // Home replaces it, unless a newer navigation already left it.
    if (to === '/' || viewExists(to) !== undefined) return
    void going.then(() => {
      // Settled: left the view, or the state answered (also while navigating).
      const settled = () => {
        if (router.currentRoute.value.fullPath !== to) return true
        const exists = viewExists(to)
        if (exists === undefined) return false
        if (!exists) void router.replace('/')
        return true
      }
      if (settled()) return
      const stop = watch([herdrState, () => router.currentRoute.value.fullPath], () => { if (settled()) stop() })
    })
  }
}

function viewExists(path: string): boolean | undefined {
  const s = herdrState.value
  if (!s.ok || s.ready === false) return undefined
  const id = decodeURIComponent(path.slice(3).split(/[?#]/)[0]!)
  return path.startsWith('/a/') ? s.panes.some(p => p.id === id) : !!tabOf(id)
}
