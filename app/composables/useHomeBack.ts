// Settings › Phone › Back button. Off: Back returns to the previous page.
// On: from a conversation or the Board, Back goes to Home (utils/homeBack.ts).
export const homeBack = syncedRef('homeBack', flag.read(false), flag.write)
export const backGoesHome = () => homeBack.value && !desk.value
