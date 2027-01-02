import type { RouterConfig } from '@nuxt/schema'
import { createWebHashHistory } from 'vue-router'
import { reachableState } from '~/utils/viewHistory'

export default {
  history(base) {
    if (import.meta.server) return
    const state = reachableState(history.state)
    if (state !== history.state) history.replaceState(state, '')
    const stack = createWebHashHistory(base)
    // A window's entry (useSheetBack.ts) has the URL and position of the page
    // under it. A pop between the two is not a navigation: Vue Router never hears
    // of it, so it neither cancels one under way nor runs the page's guards.
    const listen = stack.listen.bind(stack)
    stack.listen = callback => listen((to, from, info) => {
      if (to !== from || info.delta) callback(to, from, info)
    })
    return stack
  },
} satisfies RouterConfig
