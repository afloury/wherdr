// WS /ws/term?pane=…&cols=…&rows=…[&takeover=1]: terminal stream of the pane
// (see coreTerm.ts). An open stream keeps a task's agent from its release,
// what is typed in it counts as the user's message to it (pmTalk.ts).
import { streamOpen, userWrote } from '../../utils/pmTalk'
import { resumeAtReset } from '../../utils/resumeAtReset'

const sessions = new Map<string, TermSession>()
const addresses = new Map<string, string>()
// Escape alone, typed (xterm) or from the key bar.
const ESCAPE = /"text":"\\u001b"|"keys":\["esc"\]/

export default defineWebSocketHandler({
  upgrade: request => checkUpgrade(request),
  open(peer) {
    watchPeer(peer)
    const url = new URL(peer.request?.url || '/', 'http://x')
    const ws = {
      send: (d: string) => peer.send(d),
      close: (code?: number, reason?: string) => peer.close(code, reason),
      isOpen: () => isOpen(peer),
    }
    const sess = openCoreTerm(ws, url, { endpoint: process.env.HC_SOCKET, address: pane => findPane(pane)?.coreAddress, log })
    if (sess) sessions.set(peer.id, sess)
    const address = sess ? findPane(url.searchParams.get('pane') || '')?.coreAddress : undefined
    if (address) { addresses.set(peer.id, address); streamOpen(address, 1) }
  },
  message(peer, message) {
    const raw = messageText(message)
    if (raw) sessions.get(peer.id)?.onMessage(raw)
    const address = addresses.get(peer.id)
    if (address && raw?.includes('"terminal.input"')) { userWrote(address); resumeAtReset().cancel(address, 'wrote') }
    // Escape stops Pi's turn like Stop: its follow-ups are not typed after it (coreHeld.ts).
    if (address && raw && ESCAPE.test(raw)) heldMessages.stop(address)()
  },
  close(peer, details) {
    unwatchPeer(peer)
    const s = sessions.get(peer.id)
    sessions.delete(peer.id)
    streamOpen(addresses.get(peer.id), -1)
    addresses.delete(peer.id)
    // 1000: the client closed its terminal (anything else: the connection dropped).
    s?.onClose(details?.code === 1000)
  },
})
