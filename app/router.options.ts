import type { RouterConfig } from '@nuxt/schema'
import { createWebHashHistory } from 'vue-router'
import { backGoesHome } from '~/composables/useHomeBack'
import { isWindowPop } from '~/composables/useSheetBack'
import { listenHomeBack } from '~/utils/homeBack'
import { reachableState } from '~/utils/viewHistory'

export default {
  history(base) {
    if (import.meta.server) return
    const state = reachableState(history.state)
    if (state !== history.state) history.replaceState(state, '')
    // Read before Vue Router's listener and the one that closes the windows.
    let windowPop = false
    let hashLink = false
    window.addEventListener('popstate', (e) => {
      hashLink = e.state === null
      windowPop = !hashLink && isWindowPop()
    }, { capture: true })
    const stack = createWebHashHistory(base)
    const listen = stack.listen.bind(stack)
    stack.listen = (callback) => {
      const pop = listenHomeBack(stack, backGoesHome, callback)
      return listen((to, from, info) => {
        // The browser followed a #/ link by itself: Vue Router gives the new entry
        // the position of the one it came from, as a window's. It is one further,
        // or Back between the two would pass for a window closing.
        if (hashLink) {
          const position = Number(stack.state.position) + 1
          stack.state.position = position
          history.replaceState({ ...history.state, position }, '')
        }
        // A window's entry (useSheetBack.ts) has the URL and position of the page
        // under it. A pop between the two is not a navigation: Vue Router never hears
        // of it, so it neither cancels one under way nor runs the page's guards.
        // The page may have changed its URL since (/board?add=1 drops add once the
        // window is open): the entry under the window takes the URL shown.
        if (!info.delta && (to === from || windowPop)) {
          if (to !== from) stack.replace(from)
          return
        }
        pop(to, from, info)
      })
    }
    return stack
  },
} satisfies RouterConfig
