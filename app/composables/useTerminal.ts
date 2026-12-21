// Terminal of a pane: xterm.js connected to /ws/term (Herdr's ANSI frames).
// Herdr keeps the history: no local scrollback, scrolling is
// requested from the server (terminal.scroll).
// herdr-core (`web.capabilities.core`): the raw stream, with its history, is
// kept and scrolled by xterm; the server owns the size and gets credit back
// once xterm has written each frame (see server/utils/coreTerm.ts).
import { createSocketProbe } from '~/utils/socketProbe'
import { backoff } from '~/utils/backoff'
import { DESK_QUERY } from '~/utils/layoutMode'
// Types only: the code is loaded when a terminal is shown (utils/xtermLoader.ts).
import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import type { WebglAddon } from '@xterm/addon-webgl'
import { loadWebgl, loadXterm } from '~/utils/xtermLoader'
import { offerNewBuild } from '~/composables/useAppVersion'
import { proposeTerminalSize, terminalPixelWidth } from '~/utils/terminalSize'
import { noteViewerGrid } from '~/utils/viewerGrid'
import { writeTerminalFrame } from '~/utils/terminalFrame'
import { guardWebglCanvasSize, MAX_WEBGL_PIXELS, webglBufferOf, webglBufferUnusable } from '~/utils/terminalRenderer'
import { bindTerminalSelection } from '~/utils/terminalSelection'
import { copyOnSelect } from './useCopyOnSelect'
import { bindTerminalLinks, type TerminalLinks } from '~/utils/terminalLinks'
import { bindTerminalKeys } from '~/utils/terminalKeys'
import { terminalReplies } from '~/utils/terminalReplies'
import { bindTerminalImagePaste } from '~/utils/terminalPaste'
import { fmtBytes } from '~/utils/bytes'
import { OSC52_MAX_BYTES, bindTerminalOsc52, copyAgentText } from '~/utils/terminalOsc52'
import { uploadPhoto } from '~/utils/photoUpload'
import { terminalClosedText, terminalUnavailableText } from '~/utils/terminalClosed'
import { bindTerminalMouse, terminalCell } from '~/utils/terminalMouse'
import { TERM_FONT, onFontsLoaded } from '~/utils/terminalFont'
import { createWheelPacer, trackSgrMouse, wheelReports, type SgrMouse } from '~/utils/terminalWheel'
import { virtualNavigationBytes, virtualNavigationKeys } from '~/utils/keybarKeys'
import { createCompositionTracker, toggleVirtualModifier, virtualChord, virtualInputKey, type VirtualModifier } from '~/utils/terminalModifiers'
import { registerEraseInDisplay } from '~/utils/terminalScrollback'
import { kbOpen } from './useViewport'

const CORE_SCROLLBACK = 5000
// Coalesce resize bursts into one WebGL atlas + viewport rebuild after they settle.
export const REPAINT_SETTLE_MS = 150

export interface Banner { text: string, btn: string, fn: () => void }

// `fill`: side-by-side cell, the terminal takes the whole cell instead of the
// reading column of a pane opened alone. `watchOnly`: herdr-core attaches keep the
// terminal's current size (takeover=0) until the first key, text or takeControl().
export function createTerminal(paneId: string, opts: { setBanner: (b: Banner | null) => void, hasBanner: () => boolean, fill?: () => boolean, input?: () => boolean, wheelAccel?: () => boolean, keepSavedLines?: () => boolean, watchOnly?: boolean }) {
  let term: Terminal | null = null
  let fit: FitAddon | null = null
  let webgl: WebglAddon | null = null
  let el: HTMLElement | null = null
  let tws: WebSocket | null = null
  let twsRetry = 0
  let twsTimer: ReturnType<typeof setTimeout> | undefined
  let twsIntent = false
  let lastSize = { cols: 0, rows: 0 }
  let disposed = false
  // xterm is being downloaded: what is asked meanwhile is done once it is there.
  let mountSeq = 0
  let mounting = false
  let takeoverQueued = false
  let focusQueued = false
  const loading = ref(false)
  const kbdOn = ref(false)
  const scrollInputVersion = ref(0)
  // Count parsed frames separately from the scroll rows they acknowledge.
  const frameTick = ref(0)
  // Cumulative signed rows acknowledged after xterm parses the next frame.
  const scrollAck = ref(0)
  let touchEpoch = 0
  const virtualModifiers = ref<VirtualModifier[]>([])
  const lastVirtualChord = ref('')
  const composition = createCompositionTracker()
  const toggleModifier = (key: VirtualModifier) => { virtualModifiers.value = toggleVirtualModifier(virtualModifiers.value, key) }
  const clearVirtualModifiers = () => { virtualModifiers.value = [] }
  const selectionHint = useTerminalSelectionHint()
  let unbindSelection: (() => void) | null = null
  let unbindPaste: (() => void) | null = null
  let unbindOsc52: (() => void) | null = null
  let unbindFonts: (() => void) | null = null
  let links: TerminalLinks | null = null
  let mouse: ReturnType<typeof bindTerminalMouse> | null = null
  let mouseSupported = false
  // The program asked for SGR mouse coordinates (DECSET 1006): see wheelReports.
  let mouseSgr: SgrMouse | null = null
  // Wheel reports to the program, paced on its repaints (see createWheelPacer).
  let wheelCell = { column: 0, row: 0 }
  const wheel = createWheelPacer({
    send: n => sendTerm({ type: 'terminal.wheel', text: wheelReports(n, wheelCell, mouseSgr?.on() === true, (term?.rows || 24) + 1) }),
    page: () => term?.rows || 24,
    accel: opts.wheelAccel,
  })
  let coreStream = false
  // herdr-core: whether this viewer's size is the terminal's (see coreTerm.ts).
  let coreControl = true
  // A core program cleared its screen (ED 2) while watching. The rows the
  // screen held are gone (and, with ED 3 swallowed, so is any trace of where
  // the screen started): the next followCursor() scrolls back to the bottom
  // before placing the cursor row.
  let screenErased = false
  let sizeBanner: Banner | null = null
  // Asked before the stream was attached (composer focused on arrival): sent once it is.
  let controlPending = false
  // Watch-only until this viewer first types or takes control: no fit banner meanwhile.
  let watching = Boolean(opts.watchOnly)
  // The socket dropped while another viewer owned the size: the automatic
  // reconnect keeps watching (takeover=0) instead of taking the size back.
  let resumeWatching = false
  function takeControl() {
    watching = false
    resumeWatching = false
    if (coreStream && sendTerm({ type: 'take.control' })) controlPending = false
    else controlPending = true
  }
  // What a socket reported holds for that socket only. The controller outlives
  // the view (Conversation/Terminal toggle) and sockets get replaced: a stale
  // coreStream would skip the next fit and attach at xterm's default 80×24.
  function forgetStream() {
    wheel.cancel()
    cancelFollowSettle()
    mouseSupported = false
    coreStream = false
    coreControl = true
    screenErased = false
    if (sizeBanner) { sizeBanner = null; opts.setBanner(null) }
  }
  // Watching a terminal taller than this screen (another viewer owns the size,
  // or the keyboard covers the bottom while typing elsewhere): shift it so the
  // cursor row, where the newest output is, stays in view.
  let followRaf1 = 0
  let followRaf2 = 0
  function cancelFollowSettle() {
    if (followRaf1) { cancelAnimationFrame(followRaf1); followRaf1 = 0 }
    if (followRaf2) { cancelAnimationFrame(followRaf2); followRaf2 = 0 }
  }
  // The host's box lands on the layout pass, not in the tick that flips
  // kbOpen: re-measure on the next two frames so a shift is never computed
  // from a height that is still settling.
  function scheduleFollowSettle() {
    cancelFollowSettle()
    followRaf1 = requestAnimationFrame(() => {
      followRaf1 = 0
      followCursor()
      followRaf2 = requestAnimationFrame(() => {
        followRaf2 = 0
        followCursor()
      })
    })
  }
  const isWatching = () => (coreStream && !coreControl) || (kbOpen.value && !kbdOn.value)
  function followCursor() {
    const screen = term?.element?.querySelector('.xterm-screen') as HTMLElement | null
    if (!term || !screen || !el || !term.rows) return
    if (coreStream && !coreControl && screenErased) {
      screenErased = false
      term.scrollToBottom()
    } else {
      screenErased = false
    }
    const rowPx = screen.offsetHeight / term.rows
    // Never project a lift from a zero, negative or disconnected host: layout
    // has not given the terminal a real height yet (the keyboard is still
    // sliding, the view is parked), and the lift it implies would move the
    // whole grid off screen.
    const shown = el.isConnected ? el.clientHeight - (screen.offsetTop || 0) : 0
    if (rowPx > 0 && shown <= 0) {
      if (screen.style.transform) screen.style.transform = ''
      return
    }
    const over = isWatching() ? (term.buffer.active.cursorY + 1) * rowPx - shown : 0
    screen.style.transform = over > 0 ? `translateY(${-Math.ceil(over)}px)` : ''
  }
  function offerFit() {
    followCursor()
    const fits = !term || !fit || (() => {
      const p = proposeTerminalSize(term!)
      return !p || (p.cols === term!.cols && p.rows === term!.rows)
    })()
    if (!coreStream || coreControl || fits || watching) {
      if (sizeBanner) { sizeBanner = null; opts.setBanner(null) }
      return
    }
    if (sizeBanner || opts.hasBanner()) return
    sizeBanner = {
      text: tl('Shown at the size of another screen.', 'Affiché à la taille d’un autre écran.'),
      btn: tl('Fit to this screen', 'Adapter à cet écran'),
      fn: () => fitThenControl(takeControl),
    }
    opts.setBanner(sizeBanner)
  }
  // Taking control from under the banner (Fit to this screen, typing, a key of
  // the keybar): fit to the full height once the banner is gone, then take
  // control, so the program is resized once, to its final size. `watching`
  // keeps that fit from offering the banner again before control is taken.
  function fitThenControl(take: () => void) {
    sizeBanner = null
    opts.setBanner(null)
    nextTick(() => { watching = true; fitNow(true); take() })
  }
  // Typing under the banner waits for that fit, in order.
  let heldInput: unknown[] | null = null

  const wsBase = () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`

  // Resolves true once the terminal is in `host`, false if it was disposed (or
  // xterm could not be downloaded: a banner then offers to retry) meanwhile.
  async function mount(host: HTMLElement): Promise<boolean> {
    el = host
    // Clear before xterm handles paste, including a one-character paste.
    host.addEventListener('paste', clearVirtualModifiers, true)
    disposed = false
    webglDropped = false
    webglDroppedAt = null
    twsRetry = 0
    const seq = ++mountSeq
    mounting = true
    loading.value = true
    const renderer = terminalRenderer.value
    let xterm: Awaited<ReturnType<typeof loadXterm>>
    let gl: Awaited<ReturnType<typeof loadWebgl>> | null
    try {
      // Both at once: the WebGL renderer is in place before the first fit, as before.
      [xterm, gl] = await Promise.all([loadXterm(), renderer === 'webgl' ? loadWebgl().catch(() => null) : null])
    } catch {
      // A deployment may have removed this version's xterm files (not
      // precached, shared/precache.ts): the banner offers the new version.
      void offerNewBuild()
      if (seq !== mountSeq || disposed) return false
      mounting = false
      loading.value = false
      opts.setBanner({
        text: tl('The terminal could not be loaded.', 'Le terminal n’a pas pu être chargé.'),
        btn: t('Retry'),
        fn: () => {
          opts.setBanner(null)
          if (host.isConnected) void mount(host).then((ok) => { if (ok && !opts.hasBanner()) connect(false) })
        },
      })
      return false
    }
    if (seq !== mountSeq || disposed) return false
    mounting = false
    loading.value = false
    term = new xterm.Terminal({
      fontFamily: TERM_FONT,
      fontSize: fontSize.value,
      // Line height 1: block characters (Claude Code logo) and
      // box-drawing lines must touch from one line to the next.
      lineHeight: 1,
      scrollback: 0, // Herdr keeps the history; scrolling happens on the server
      cursorBlink: false,
      allowProposedApi: true,
      macOptionIsMeta: true,
      macOptionClickForcesSelection: true,
      // Palette of the app theme (Settings → Theme), updated live.
      theme: terminalTheme.value,
    })
    fit = new xterm.FitAddon()
    term.loadAddon(fit)
    term.open(host)
    mouse = bindTerminalMouse(term, () => mouseSupported && opts.input?.() !== false, event => sendTerm(event))
    // Selection of the visible text, copied on release or with ⌘C.
    unbindSelection = bindTerminalSelection(term, () => toast(t('Copied')), () => copyOnSelect.value)
    // OSC 8 hyperlinks and http(s) URLs, opened in a new tab.
    links = bindTerminalLinks(term, t)
    // Pasted image: its path on the agent's machine, pasted through Herdr,
    // which the agent attaches as an image.
    unbindPaste = bindTerminalImagePaste(host, {
      upload: async f => (await uploadPhoto(paneId, f)).path,
      paste: text => sendTerm({ type: 'paste', text }),
      report: message => toast(message, true),
    })
    // OSC 52: what the agent copies lands in this device's clipboard. Refused
    // without a gesture (iOS Safari): offered again on a tap.
    unbindOsc52 = bindTerminalOsc52(term, {
      enabled: () => agentClipboard.value,
      write: text => copyAgentText(text, navigator.clipboard, {
        copied: () => toast(t('The agent copied text')),
        refused: refused => toastAction(t('The agent copied text — tap to copy'), t('Copy'), () => {
          copyAgentText(refused, navigator.clipboard, { copied: () => toast(t('Copied')), refused: () => toast(t('Copy failed'), true) })
        }),
      }),
      tooLarge: bytes => toast(tl(
        `Agent copy ignored: ${fmtBytes(bytes)} (limit ${fmtBytes(OSC52_MAX_BYTES)})`,
        `Copie de l’agent ignorée : ${fmtBytes(bytes)} (limite ${fmtBytes(OSC52_MAX_BYTES)})`,
      )),
    })
    // The device's choice may change while the terminal stays mounted (and
    // while xterm was loading: then the add-on is fetched now).
    if (terminalRenderer.value === renderer && (renderer !== 'webgl' || gl)) applyRenderer(renderer, gl?.WebglAddon ?? null)
    else void setRenderer(terminalRenderer.value)
    // JetBrains Mono (bundled): once loaded, xterm re-measures its cells.
    const t0 = term
    Promise.all([
      document.fonts?.load(`${fontSize.value}px "JetBrains Mono Variable"`),
      document.fonts?.load(`${fontSize.value}px "Wherdr Symbols"`, '─▀█⎿⏵⏺✻✳'),
    ]).then(() => {
      if (disposed || term !== t0) return
      t0.options.fontFamily = TERM_FONT
      fitNow(true)
      t0.refresh(0, t0.rows - 1)
    }).catch(() => {})
    // Nerd Font icons load on first use (unicode-range): the WebGL atlas
    // may already hold empty boxes for them, redraw once the face arrives.
    unbindFonts = onFontsLoaded(() => {
      if (disposed || term !== t0) return
      t0.clearTextureAtlas()
      t0.refresh(0, t0.rows - 1)
    })
    const ta = term.textarea
    if (ta) {
      ta.setAttribute('autocorrect', 'off')
      ta.setAttribute('autocapitalize', 'off')
      ta.setAttribute('spellcheck', 'false')
      ta.addEventListener('blur', () => { kbdOn.value = false })
      ta.addEventListener('focus', () => { kbdOn.value = true })
      ta.addEventListener('compositionstart', composition.start)
      ta.addEventListener('compositionend', composition.end)
    }
    // Capture on the terminal's element runs before xterm's own keydown
    // listener on the textarea, so the stale flag is dropped before xterm
    // emits the keystroke's data (cancelled IME, then Alt + ←).
    term.element?.addEventListener('keydown', composition.keydown, true)
    // Wheel: xterm does nothing with it (it would send ↑/↓ to the agent, see
    // utils/terminalWheel.ts); TerminalView converts it to terminal.scroll.
    term.attachCustomWheelEventHandler(() => false)
    mouseSgr = trackSgrMouse(term)
    // Antigravity (agy) answers SIGWINCH with `ESC[2J ESC[3J ESC[H`: it
    // clears the screen and the saved lines, then redraws only its footer. On
    // an agy pane the saved lines are this xterm's history: ED 3 is swallowed,
    // and ED 2 first scrolls the screen into the scrollback. Every other
    // program keeps xterm's stock erase behavior. A cleared screen blanks every
    // row a watching viewer could have scrolled onto, so followCursor()
    // returns xterm's viewport to the bottom before placing the cursor row.
    registerEraseInDisplay(term, () => coreStream && opts.keepSavedLines?.() === true, () => {
      if (!coreControl) screenErased = true
    })
    // Shift+Enter as a named key; Ctrl+V (outside Apple) and F12 left to the browser.
    bindTerminalKeys(term, key => sendVirtualKey(key))
    const isReply = terminalReplies(term)
    term.onData(d => {
      const reply = isReply()
      if (opts.input?.() === false) return
      // The terminal answering a query: no typing, so no modifier, scroll or control
      // side effect (server/utils/coreTerm.ts sends it as AUTOMATIC_INPUT).
      if (reply) { if (tws?.readyState === 1) tws.send(JSON.stringify({ type: 'terminal.input', text: d, auto: true })); return }
      // IME-committed text is data, not a keystroke: a composed ASCII
      // character must not spend an armed modifier as a shortcut.
      if (composition.active || composition.takeEnded()) {
        clearVirtualModifiers()
        sendTerm({ type: 'terminal.input', text: d })
        return
      }
      if (virtualModifiers.value.length) {
        const key = virtualInputKey(d)
        if (key) { void sendVirtualKey(key); return }
        clearVirtualModifiers()
      }
      sendTerm({ type: 'terminal.input', text: d })
    })
    term.onBinary((d) => {
      if (opts.input?.() === false) return
      const bytes = Uint8Array.from(d, c => c.charCodeAt(0) & 0xff)
      sendTerm({ type: 'terminal.input', bytes: bytesToB64(bytes) })
    })
    if (focusQueued) focus()
    return true
  }

  const probe = createSocketProbe(() => tws)
  let handshake: ReturnType<typeof setTimeout> | undefined
  // Core may accept the attach without painting. Only DATA bytes prove it
  // painted: the relay's empty reset/resize frames do not. Even an idle core
  // sends an ANSI snapshot on attach, so no new program output is required.
  let frameWait: ReturnType<typeof setTimeout> | undefined
  watch(socketWake, () => {
    if (document.hidden || !twsIntent || disposed || opts.hasBanner()) return
    if (!isConnected()) connect(false)
    else void probe.recover(() => {
      if (!disposed && twsIntent && !document.hidden && !opts.hasBanner()) connect(false)
    })
  })

  function sendTerm(obj: unknown): boolean {
    const typing = ['terminal.input', 'paste', 'keys'].includes((obj as { type?: string })?.type || '')
    if (typing && heldInput) { heldInput.push(obj); return true }
    if (typing && sizeBanner && tws?.readyState === 1) {
      heldInput = [obj]
      fitThenControl(() => {
        const held = heldInput || []
        heldInput = null
        for (const o of held) sendTerm(o)
      })
      return true
    }
    if ((obj as { type?: string })?.type === 'paste') clearVirtualModifiers()
    if (typing) { watching = false; resumeWatching = false }
    if (smoothTouchScrolling.value && ['terminal.input', 'paste'].includes((obj as { type?: string })?.type || '')) {
      scrollInputVersion.value++
      cancelTouchScroll()
    }
    if (tws && tws.readyState === 1) {
      tws.send(JSON.stringify(obj))
      return true
    }
    return false
  }

  // Logical keys (esc, up, shift+tab…), encoded by Herdr according to the terminal
  // mode: through the WebSocket if it is open, otherwise through the API.
  async function sendKeys(keys: string[]) {
    if (smoothTouchScrolling.value) { scrollInputVersion.value++; cancelTouchScroll() }
    if (sendTerm({ type: 'keys', keys })) return
    try {
      await api('/api/input', { pane_id: paneId, keys })
      haptic()
    } catch (err) { toast((err as Error).message, true) }
  }

  async function sendVirtualKey(key: string) {
    if (opts.input?.() === false) return
    const chord = virtualChord(key, virtualModifiers.value)
    clearVirtualModifiers()
    lastVirtualChord.value = chord
    const bytes = virtualNavigationBytes(chord)
    if (bytes) {
      if (!sendTerm({ type: 'terminal.input', text: bytes })) await sendKeys(virtualNavigationKeys(chord, useRuntimeConfig().public.core === true))
      return
    }
    await sendKeys([chord])
  }

  let repaintTimer: ReturnType<typeof setTimeout> | undefined
  let kbRepaintRaf = 0
  function cancelRepaint() {
    clearTimeout(repaintTimer)
    repaintTimer = undefined
    if (kbRepaintRaf) {
      cancelAnimationFrame(kbRepaintRaf)
      kbRepaintRaf = 0
    }
  }
  // A resize reallocates the WebGL canvas, and opening/closing the phone
  // keyboard clips or uncovers it; on some mobile GPUs (Adreno 830, Chrome
  // Android) the glyph atlas or drawing buffer holds noise/blank tiles until
  // rebuilt once after the change settles.
  function repaintNow() {
    clearTimeout(repaintTimer)
    repaintTimer = undefined
    if (!term || !webgl || disposed) return
    term.clearTextureAtlas()
    if (term.rows > 0) term.refresh(0, term.rows - 1)
  }
  function scheduleRepaint() {
    if (!term || !webgl || disposed) return
    clearTimeout(repaintTimer)
    repaintTimer = setTimeout(repaintNow, REPAINT_SETTLE_MS)
  }

  function fitNow(send: boolean) {
    if (!term || !fit || !el || !el.parentElement) return
    // Measured on the parent of .xterm (#term), not .xterm itself (as FitAddon does).
    // On the phone, the inset of #term already defines its width.
    const desktop = matchMedia(DESK_QUERY).matches && !opts.fill?.()
    el.style.width = desktop ? `${terminalPixelWidth(el.parentElement.clientWidth, contentWidth.value)}px` : ''
    const p = proposeTerminalSize(term)
    if (!p || !p.cols || !p.rows) { followCursor(); return }
    const d = { cols: p.cols, rows: p.rows }
    // The keyboard covering the window is a rows-only change: while it is
    // open and the terminal is not what is being typed in, resizing is pure
    // churn — a SIGWINCH and a full repaint for rows the keyboard hides. The
    // pane keeps its size, and the close fits back to it as a no-op. Typing
    // into the terminal itself still resizes: the prompt must stay visible.
    const covered = kbOpen.value && !kbdOn.value && d.cols === lastSize.cols
    if (!covered) noteViewerGrid(d.cols, d.rows)
    if (!coreStream && !covered && (d.cols !== term.cols || d.rows !== term.rows)) {
      term.resize(d.cols, d.rows)
      scheduleRepaint()
    }
    // Under the size banner the measure is short by the banner's height: never
    // stored as this viewer's size, or taking control would resize twice.
    if (send && !covered && !sizeBanner && (d.cols !== lastSize.cols || d.rows !== lastSize.rows)) {
      if (sendTerm({ type: 'terminal.resize', cols: d.cols, rows: d.rows })) lastSize = { cols: d.cols, rows: d.rows }
    }
    if (coreStream && !covered) offerFit()
    else followCursor()
    syncWebgl()
  }

  // Theme change while the terminal is shown.
  watch(terminalTheme, (th) => { if (term) term.options.theme = th })
  // Keyboard open/close clips or uncovers the WebGL canvas: rebuild once the
  // layout has settled, whatever the grid did.
  watch(kbOpen, (open, wasOpen) => {
    if (open === wasOpen || !term || disposed) return
    if (kbRepaintRaf) cancelAnimationFrame(kbRepaintRaf)
    kbRepaintRaf = requestAnimationFrame(() => {
      kbRepaintRaf = 0
      repaintNow()
    })
  }, { flush: 'post' })
  // The preference changes the width in pixels, then FitAddon re-measures.
  watch(contentWidth, () => nextTick(() => fitNow(true)))

  // The WebGL add-on is downloaded the first time it is chosen; until then (or
  // if that fails) xterm keeps the HTML renderer it starts with.
  let rendererSeq = 0
  // WebGL is dropped for a grid the browser cannot draw: its drawing buffer is
  // clamped (nothing reaches the screen) or its canvas is over the safe size.
  // `webglCap` starts at the safe size and tightens to what the browser really
  // gave the first time it clamped one, so a retry after a shrink is honest.
  let webglDropped = false
  let webglDroppedAt: { cols: number, rows: number } | null = null
  let webglCap = MAX_WEBGL_PIXELS
  function dropWebgl() {
    const old = webgl
    webgl = null
    webglDropped = true
    webglDroppedAt = term ? { cols: term.cols, rows: term.rows } : null
    try { old?.dispose() } catch { /* torn down with its terminal */ }
    reportTerminalRenderer('html-fallback')
    if (term && term.rows > 0) term.refresh(0, Math.max(0, term.rows - 1))
  }
  // The canvas the add-on would get for the current grid (device pixels).
  function intendedCanvas(): { width: number, height: number } | null {
    const cell = (term as unknown as { _core?: { _renderService?: { dimensions?: { css?: { cell?: { width: number, height: number } } } } } })?._core?._renderService?.dimensions?.css?.cell
    if (!term || !cell?.width || !cell.height) return null
    const dpr = globalThis.devicePixelRatio || 1
    return { width: Math.round(term.cols * cell.width * dpr), height: Math.round(term.rows * cell.height * dpr) }
  }
  function inheritedWebglFits() {
    if (!term || webglCap <= 0) return false
    const intended = intendedCanvas()
    // Without xterm's measured cell (a bare terminal), the shrink itself is the
    // only evidence; the check after the add-on loads drops it again if not.
    return !intended || intended.width * intended.height <= webglCap
  }
  function syncWebgl() {
    if (!term || disposed) return
    if (webgl) {
      const buffer = webglBufferOf(webgl)
      if (!buffer) return
      const clamped = buffer.drawingBufferWidth < buffer.width - 2 || buffer.drawingBufferHeight < buffer.height - 2
      // What the browser really allowed becomes the ceiling for a retry.
      if (clamped) webglCap = Math.min(webglCap, buffer.drawingBufferWidth * buffer.drawingBufferHeight)
      if (webglBufferUnusable(buffer, webglCap)) dropWebgl()
      return
    }
    // A grid that shrank (Fit to this screen, a width change) may fit again:
    // reuse the normal WebGL load path. Until it shrinks there is nothing to
    // gain from re-creating an add-on the browser will clamp anyway.
    if (!webglDropped || terminalRenderer.value !== 'webgl') return
    if (!webglDroppedAt || (term.cols >= webglDroppedAt.cols && term.rows >= webglDroppedAt.rows)) return
    if (!inheritedWebglFits()) return
    webglDropped = false
    void setRenderer('webgl')
  }
  async function setRenderer(renderer: 'webgl' | 'html') {
    if (!term) return
    const seq = ++rendererSeq
    const current = term
    let Webgl: typeof WebglAddon | null = null
    if (renderer === 'webgl') {
      try { Webgl = (await loadWebgl()).WebglAddon }
      catch { /* offline: HTML renderer */ }
      if (seq !== rendererSeq || term !== current) return
    }
    applyRenderer(renderer, Webgl)
  }
  function applyRenderer(renderer: 'webgl' | 'html', Webgl: typeof WebglAddon | null) {
    if (!term) return
    rendererSeq++
    if (webgl) {
      const old = webgl
      webgl = null
      old.dispose()
    }
    if (renderer === 'webgl') {
      let addon: WebglAddon | null = null
      try {
        if (!Webgl) throw new Error('WebGL add-on not loaded')
        addon = new Webgl()
        const next = addon
        addon.onContextLoss(() => {
          if (webgl !== next) return
          webgl = null
          next.dispose()
          reportTerminalRenderer('html-fallback')
          fitNow(true)
        })
        term.loadAddon(addon)
        // Backing store at CSS size × devicePixelRatio, whatever the browser reports.
        guardWebglCanvasSize(addon, undefined, scheduleRepaint)
        webgl = addon
        webglDropped = false
        webglDroppedAt = null
        reportTerminalRenderer('webgl')
      } catch {
        try { addon?.dispose() } catch { /* addon partially activated */ }
        // WebGL unavailable: xterm keeps the HTML renderer.
        reportTerminalRenderer('html-fallback')
      }
    } else {
      webglDropped = false
      webglDroppedAt = null
      reportTerminalRenderer('html')
    }
    // The cell size may change with the renderer. The wheel and
    // the pane size stay handled by fitNow / TerminalView.
    fitNow(true)
    syncWebgl()
  }
  watch(terminalRenderer, r => void setRenderer(r))

  function setFontSize(n: number) {
    if (!term) return
    term.options.fontSize = n
    fitNow(true)
  }

  function connect(takeover: boolean) {
    if (disposed) return
    // Before xterm is there: the view connects once mounted; a take-over asked
    // meanwhile is kept for that connection.
    if (!term) { if (mounting && takeover) takeoverQueued = true; return }
    if (takeoverQueued) { takeover = true; takeoverQueued = false }
    clearTimeout(twsTimer)
    clearTimeout(handshake)
    clearTimeout(frameWait)
    probe.cancel()
    if (tws) {
      tws.onclose = null
      try { tws.close(1000) }
      catch { /* already closed */ }
    }
    forgetStream()
    fitNow(false)
    // The size this attach asks for: the server's, until a resize says otherwise.
    const asked = { cols: term.cols, rows: term.rows }
    const q = new URLSearchParams({ pane: paneId, cols: String(asked.cols), rows: String(asked.rows) })
    if (takeover) q.set('takeover', '1')
    else if (watching || resumeWatching) q.set('takeover', '0')
    loading.value = true
    twsIntent = true
    let closedReason: string | null = null
    let gotFrame = false
    let lastErr = ''
    touchEpoch++
    if (smoothTouchScrolling.value) scrollInputVersion.value++
    const ws = new WebSocket(`${wsBase()}/ws/term?${q}`)
    tws = ws
    // A CONNECTING socket fires nothing: if the handshake hangs (network not
    // really back yet) nothing retries -- close it on a deadline so onclose
    // schedules the next attempt.
    handshake = setTimeout(() => {
      if (tws === ws && ws.readyState === 0) { try { ws.close() } catch { /* ignore */ } }
    }, 6000)
    ws.onopen = () => {
      if (tws !== ws) return
      clearTimeout(handshake)
      frameWait = setTimeout(() => {
        if (tws !== ws || gotFrame) return
        lastErr = lastErr || t('the machine sent nothing in time')
        try { ws.close() } catch { /* already closed */ }
      }, 12000)
      lastSize = asked
      ws.send(JSON.stringify({ type: 'visibility', visible: !document.hidden }))
      // A fit measured while the socket connected had nowhere to go.
      fitNow(true)
    }
    ws.onmessage = (e) => {
      if (tws !== ws) return
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let m: any
      try { m = JSON.parse(e.data) }
      catch { return }
      if (m.type === 'web.capabilities') {
        mouseSupported = m.mouse === true
        coreStream = m.core === true
        if (term) term.options.scrollback = coreStream ? CORE_SCROLLBACK : 0
      } else if (m.type === 'terminal.frame') {
        const bytes = b64ToBytes(m.bytes || '')
        // A size event can precede capabilities; an empty frame is never paint.
        if (!gotFrame && bytes.length > 0) {
          gotFrame = true
          twsRetry = 0
          clearTimeout(frameWait)
        }
        if (gotFrame) loading.value = false
        if (!term) return
        const current = term
        const credit = coreStream && Number.isInteger(m.credit) && m.credit > 0 ? m.credit : 0
        // Size and reset apply in stream order (see utils/terminalFrame.ts).
        // Core repaints the screen and its history on each attach.
        writeTerminalFrame(current, { width: m.width, height: m.height, reset: coreStream && m.full === true, bytes }, {
          resized: () => {
            if (term !== current) return
            if (smoothTouchScrolling.value) { scrollInputVersion.value++; cancelTouchScroll() }
            scheduleRepaint()
            if (coreStream) offerFit()
            syncWebgl()
          },
          reset: () => { mouseSgr?.reset(); screenErased = false },
          written: () => {
            if (credit && tws === ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'credit', bytes: credit }))
            if ((coreStream && !coreControl) || (kbOpen.value && !kbdOn.value)) followCursor()
            selectionHint.refresh(current, mouseSupported)
            if (smoothTouchScrolling.value) frameTick.value++
            if (bytes.length) wheel.frame()
          },
        })
      } else if (m.type === 'terminal.control') {
        coreControl = m.on === true
        if (controlPending && !coreControl) takeControl()
        else controlPending = false
        offerFit()
      } else if (m.type === 'scroll.ack') {
        if (smoothTouchScrolling.value && m.epoch === touchEpoch && Number.isFinite(m.lines) && term) {
          // Queue behind the covering frame, including when write's callback
          // ran before the separate ack packet arrived.
          const epoch = touchEpoch
          term.write('', () => { if (epoch === touchEpoch && smoothTouchScrolling.value) scrollAck.value += m.lines })
        }
      } else if (m.type === 'pong') {
        probe.pong(ws)
      } else if (m.type === 'terminal.closed') {
        closedReason = terminalClosedText(m)
      } else if (m.type === 'herdr.stderr') {
        if (!/^run 'herdr --help'/.test(m.message)) lastErr = m.message
      } else if (m.type === 'web.error') {
        toast(m.message, true)
      }
    }
    ws.onclose = () => {
      if (tws !== ws) return
      if (smoothTouchScrolling.value) { scrollInputVersion.value++; touchEpoch++ }
      clearTimeout(handshake)
      clearTimeout(frameWait)
      tws = null
      if (coreStream) resumeWatching = !coreControl
      forgetStream()
      followCursor()
      loading.value = false
      probe.cancel()
      if (!twsIntent || disposed) return
      if (closedReason && /already has an attached client/.test(closedReason)) {
        return opts.setBanner({ text: t('This terminal is already open elsewhere.'), btn: t('Take control'), fn: () => { opts.setBanner(null); connect(true) } })
      }
      if (closedReason && /taken over/.test(closedReason)) {
        return opts.setBanner({ text: t('Another client took control.'), btn: t('Take back control'), fn: () => { opts.setBanner(null); connect(true) } })
      }
      if (!currentPane.value && herdrState.value.ok) return // pane closed: the banner is already there
      if (document.hidden) return // we will reconnect on return
      // Repeated failures without a single frame: we stop and show the error
      // rather than loop -- but only for a real reason (the server closed it
      // or reported an error). A transport that never connects deserves an
      // open-ended retry while the page is visible: the tunnel just is not
      // back yet.
      if (!gotFrame && twsRetry >= 3 && (lastErr || closedReason)) {
        twsRetry = 0
        const why = lastErr || closedReason
        return opts.setBanner({ text: terminalUnavailableText(why), btn: t('Retry'), fn: () => { opts.setBanner(null); connect(false) } })
      }
      twsTimer = setTimeout(() => connect(false), backoff(400, 6000, twsRetry++))
    }
  }

  function disconnect() {
    clearVirtualModifiers()
    if (smoothTouchScrolling.value) { scrollInputVersion.value++; touchEpoch++ }
    forgetStream()
    twsIntent = false
    clearTimeout(twsTimer)
    clearTimeout(handshake)
    clearTimeout(frameWait)
    probe.cancel()
    if (tws) {
      const ws = tws
      tws = null
      try { ws.close(1000) }
      catch { /* already closed */ }
    }
  }
  const isConnected = () => Boolean(tws && tws.readyState <= 1)

  function reset() { screenErased = false; term?.reset(); mouseSgr?.reset() }
  function focus() {
    focusQueued = !term && mounting
    term?.focus()
    kbdOn.value = true
  }
  function blur() {
    focusQueued = false
    term?.textarea?.blur()
  }
  // Tap on the touch layer: opens the link under the finger, if any.
  const tapLink = (x: number, y: number) => links?.tap(x, y) ?? false
  const hasFocus = () => Boolean(term && document.activeElement === term.textarea)
  const rowHeight = () => {
    if (!smoothTouchScrolling.value) return term && term.rows && el ? el.clientHeight / term.rows : 16
    const screen = el?.querySelector('.xterm-screen') as HTMLElement | null
    return term?.rows && screen?.clientHeight ? screen.clientHeight / term.rows : 16
  }
  const pageRows = () => term?.rows || 24
  // The cell under a point, ignoring the touch preview's offset.
  function pointCell(x?: number, y?: number) {
    const screen = term?.element?.querySelector('.xterm-screen') as HTMLElement | null
    const rect = screen?.getBoundingClientRect()
    const offset = screen?.style.transform ? new DOMMatrixReadOnly(screen.style.transform).m42 : 0
    const fixedRect = rect ? { left: rect.left, top: rect.top - offset, width: rect.width, height: rect.height } : null
    return fixedRect && term && x !== undefined && y !== undefined ? terminalCell(x, y, fixedRect, term.cols, term.rows) : null
  }
  // Scrolling requested from Herdr (the history lives there).
  function scroll(lines: number, x?: number, y?: number, modifiers = 0, touch = false, preview = true): boolean {
    if (coreStream && term) {
      // A program tracking the mouse gets the wheel (its own history: Claude
      // Code's fullscreen view); otherwise xterm scrolls the history it kept.
      if (term.modes.mouseTrackingMode !== 'none' && opts.input?.() !== false) {
        if (!tws || tws.readyState !== 1) return false
        wheelCell = pointCell(x, y) ?? { column: Math.floor(term.cols / 2), row: Math.floor(term.rows / 2) }
        // Not terminal.input: scrolling neither cancels a touch gesture nor takes control.
        wheel.push(lines)
      } else term.scrollLines(-lines)
      if (touch && preview && smoothTouchScrolling.value) scrollAck.value += lines
      return true
    }
    if (!smoothTouchScrolling.value || !touch) return sendTerm({ type: 'terminal.scroll', direction: lines > 0 ? 'up' : 'down', lines: Math.abs(lines) })
    const position = pointCell(x, y)
    return sendTerm({ type: 'terminal.scroll', direction: lines > 0 ? 'up' : 'down', lines: Math.abs(lines), ...position, modifiers, source: 'touch', epoch: touchEpoch, preview })
  }
  function cancelTouchScroll() {
    touchEpoch++
    if (smoothTouchScrolling.value) sendTerm({ type: 'touch.cancel' })
  }
  const stopSmoothWatch = watch(smoothTouchScrolling, (_, wasEnabled) => {
    touchEpoch++
    scrollInputVersion.value++
    if (wasEnabled) sendTerm({ type: 'touch.cancel', disabled: true })
  }, { flush: 'sync' })
  // Lives for the owning component's effect scope, not dispose(): AgentView
  // re-mounts TerminalView on the same controller across Conversation/Terminal toggles.
  watch([kbOpen, kbdOn], ([open], [wasOpen]) => {
    if (!isWatching()) {
      cancelFollowSettle()
      followCursor()
      return
    }
    // The keyboard's open/close changes the host's box on the layout pass, not
    // in this tick; kbdOn flipping under an already-open keyboard can
    // re-project right away and settle on the frame.
    if (open !== wasOpen) scheduleFollowSettle()
    else {
      followCursor()
      scheduleFollowSettle()
    }
  }, { flush: 'post' })

  function setVisible(visible: boolean) {
    if (!visible && smoothTouchScrolling.value) { scrollInputVersion.value++; cancelTouchScroll() }
    sendTerm({ type: 'visibility', visible })
    // Another client may have resized the pane while we were away, or the
    // host regained its height while covered.
    if (visible) nextTick(() => { fitNow(true); followCursor(); scheduleFollowSettle() })
  }

  function dispose() {
    el?.removeEventListener('paste', clearVirtualModifiers, true)
    disposed = true
    cancelRepaint()
    if (mounting) loading.value = false
    mounting = false
    takeoverQueued = false
    focusQueued = false
    stopSmoothWatch()
    cancelFollowSettle()
    const screen = term?.element?.querySelector('.xterm-screen') as HTMLElement | null
    if (screen) screen.style.transform = ''
    wheel.cancel()
    disconnect()
    unbindSelection?.()
    unbindPaste?.()
    unbindOsc52?.()
    unbindOsc52 = null
    unbindFonts?.()
    unbindFonts = null
    unbindSelection = null
    unbindPaste = null
    mouse?.dispose()
    mouse = null
    links?.dispose()
    links = null
    webgl = null // term.dispose() destroys its addons
    webglDropped = false
    webglDroppedAt = null
    term?.dispose()
    term = null
  }

  return {
    mount, connect, disconnect, takeControl, isConnected, sendTerm, sendKeys, fitNow, setFontSize,
    reset, scroll, focus, blur, tapLink, tapMouse: (x: number, y: number) => mouse?.tap(x, y), hasFocus, rowHeight, pageRows, setVisible, dispose, loading, kbdOn,
    hasBanner: opts.hasBanner, selectionHint,
    cancelTouchScroll, scrollInputVersion, frameTick, scrollAck,
    virtualModifiers, lastVirtualChord, toggleModifier, toggleVirtualModifier: toggleModifier, clearVirtualModifiers, sendVirtualKey,
  }
}

export type TerminalCtl = ReturnType<typeof createTerminal>
