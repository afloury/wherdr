// A task's update read in its sheet: told to the server, so that the notification about
// that very update closes on every device (server/utils/alertsOver.ts). Only the line that
// says it, in view, with someone at this page: not a card of a list, nor a page left open.
import type { TaskUpdate } from '#shared/alertAbout'

const LOOK_MS = 5000
export function useTaskRead(line: Ref<HTMLElement | undefined>, update: () => ({ task: string } & TaskUpdate) | undefined) {
  let inView = false, told = ''
  async function look() {
    const u = update()
    if (!u || !inView || locked.value || !attended()) return
    const key = JSON.stringify(u)
    if (key === told) return
    told = key
    // Not reached: told again at the next look.
    await api('/api/push/read', u).catch(() => { if (told === key) told = '' })
  }
  let io: IntersectionObserver | undefined
  watch(line, (el) => {
    io?.disconnect()
    inView = false
    if (!el || typeof IntersectionObserver === 'undefined') return
    io = new IntersectionObserver(([e]) => { inView = !!e?.isIntersecting; void look() })
    io.observe(el)
  }, { immediate: true, flush: 'post' })
  watch(() => JSON.stringify(update()), look, { flush: 'post' })
  const timer = setInterval(look, LOOK_MS)
  onScopeDispose(() => { clearInterval(timer); io?.disconnect() })
}
