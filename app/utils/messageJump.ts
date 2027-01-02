export interface MessageMark { key: string, time: string | null, preview: string, index: number, endIndex: number }
export interface MessagePosition { top: number, bottom: number, end: number }

// Positions are measured when the transcript changes, never while scrolling.
// A jump can hit either scroll limit before its target reaches the top; keep
// stepping from the selected message until the reader moves the view again.
export function messageAt(rows: readonly { top: number }[], y: number) {
  let lo = 0, hi = rows.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (rows[mid]!.top <= y) lo = mid + 1
    else hi = mid
  }
  return lo - 1
}

// Keep the preceding question only while reading its own turn. The next
// bubble may start a fraction below the viewport after scroll rounding.
export function pinnedMessage(rows: readonly MessagePosition[], top: number) {
  const index = messageAt(rows, top + 1)
  const row = rows[index]
  return row && row.bottom <= top && top < row.end ? index : -1
}

export function jumpNeighbours(rows: readonly { top: number }[], top: number, height: number, selected: number, atBottom: boolean) {
  if (selected >= 0) return { prev: selected - 1, next: selected + 1 }
  if (atBottom) return { prev: rows.length - 1, next: rows.length }
  const current = messageAt(rows, top + 1)
  if (current >= 0 && rows[current]!.top >= top - 1) return { prev: current - 1, next: current + 1 }
  const prev = messageAt(rows, top + height / 2)
  return { prev, next: prev + 1 }
}
