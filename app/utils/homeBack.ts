// Phone, with Settings › Phone › Back goes to Home: a back from a conversation
// or the Board returns to the app's first history entry, as Home, instead of the
// page before. Done on the pop itself, before the router hears of it, so the
// header arrow and the system gesture behave the same and the pages in between
// never show. Nothing is pushed: a further back from Home leaves the app.
import type { Router, RouterHistory } from 'vue-router'
import { internalBack, reachableState } from './viewHistory'

type Listener = Parameters<RouterHistory['listen']>[0]

const split = (location: string) => {
  const [path = '', query = ''] = location.split('?')
  const params = query.split('&').filter(Boolean)
  const rest = params.filter(p => !p.startsWith('task='))
  return { path, task: rest.length < params.length, host: rest.length ? `${path}?${rest.join('&')}` : path }
}

// What a back between two locations does: 'close' leaves the task sheet open on
// `from` for the page under it, when that page is not the entry below.
export function backAction(from: string, to: string): 'step' | 'close' | 'home' {
  const { path, task } = split(from)
  if (path !== '/board' && !path.startsWith('/a/')) return 'step'
  if (!task) return 'home'
  return split(to).path === path ? 'step' : 'close'
}

// A step back to a place the user picked (the tab's overview, what is left once
// a pane is closed), not the Back button: it goes there, whatever the setting.
let picked: string | null = null
export function stepBackTo(router: Router, path: string) {
  picked = path
  setTimeout(() => { picked = null }, 500)
  router.back()
}

export function listenHomeBack(stack: RouterHistory, enabled: () => boolean, callback: Listener): Listener {
  // The traversal under way: the next pop is its own.
  let landed: (() => void) | null = null
  function go(steps: number, then: () => void, ignored: () => void) {
    const timer = setTimeout(() => { landed = null; ignored() }, 500)
    landed = () => { clearTimeout(timer); landed = null; then() }
    history.go(steps)
  }

  return (to, from, info) => {
    if (landed) return landed()
    const exact = to === picked
    if (exact) picked = null
    const action = enabled() && info.delta < 0 && !exact ? backAction(from, to) : 'step'
    if (action === 'step') return callback(to, from, info)
    const show = (location: string) => {
      if (stack.location !== location) stack.replace(location, location === '/' ? { back: null } : undefined)
      callback(location, from, info)
    }
    if (action === 'close') {
      const close = () => show(split(from).host)
      return go(-info.delta, close, close)
    }
    const home = () => show('/')
    const down = () => internalBack(reachableState(history.state)?.back) ? go(-1, down, home) : home()
    down()
  }
}
