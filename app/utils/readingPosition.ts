// Reading position of a conversation, kept for the duration of the app
// session: coming back from Settings (or another view) reopens the conversation at
// the same place: the message in view, at the same height. On return only the end of
// the conversation is reloaded, so its time tells how far up the older slices must go.
// The distance from the bottom stands in when that message is not found.
// At the bottom of the conversation, we stay stuck to the bottom.

// The message in view: its block's key, when it was written, its top in the box.
export interface PlacedMessage { key: string, ts: string, top: number }
export interface ReadingPosition { file: string, fromBottom: number, message: PlacedMessage | null }

const NEAR_END = 120
const MAX_KEPT = 50
const positions = new Map<string, ReadingPosition>()

export function saveReadingPosition(paneId: string, file: string | null, box: { scrollTop: number, scrollHeight: number, clientHeight: number }, message: PlacedMessage | null) {
  positions.delete(paneId)
  if (!file || box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_END) return
  positions.set(paneId, { file, fromBottom: box.scrollHeight - box.scrollTop, message })
  if (positions.size > MAX_KEPT) positions.delete(positions.keys().next().value!)
}

// The position to go back to, or null (nothing kept: we go to the bottom).
export const keptPosition = (paneId: string): ReadingPosition | null => positions.get(paneId) ?? null
