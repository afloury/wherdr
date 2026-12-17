// The Coordinators section's filter toggles, ACT · IDL · HID (#1174): each
// coordinator is in one group. Hidden: the user's Hidden group (Move to hidden),
// except one that needs the user, which stays in the list. Active: a running
// agent (working, or waiting for the user's answer), a task of its project at
// work, or one waiting for the user. Idle: none of that.
export const COORDINATOR_GROUPS = ['active', 'idle', 'hidden'] as const
export type CoordinatorGroup = typeof COORDINATOR_GROUPS[number]

// status: its pane's state (statusKey), none while stopped, not started or offline;
// working, waiting: its project's tasks at work and waiting for the user (liveCounts).
export const coordinatorActive = (s: { status?: string, working?: number, waiting?: number }) =>
  s.status === 'working' || s.status === 'blocked' || !!s.working || !!s.waiting

export const coordinatorGroup = (hidden: boolean, active: boolean): CoordinatorGroup => (hidden ? 'hidden' : active ? 'active' : 'idle')

// Nothing on: today's list (all but the Hidden group); else the union of the
// groups on, in the list's order (the user's).
export function filterByGroups<T>(list: readonly T[], on: readonly CoordinatorGroup[], groupOf: (x: T) => CoordinatorGroup): T[] {
  return list.filter(x => (on.length ? on.includes(groupOf(x)) : groupOf(x) !== 'hidden'))
}

// A drop in a filtered list: the rows shown (`slots`, in their new order) take
// the places they held in the whole order; the others keep theirs.
export function placeShown(order: readonly string[], slots: readonly string[]): string[] {
  const shown = new Set(slots)
  let i = 0
  return order.map(k => (shown.has(k) ? slots[i++]! : k))
}

// The toggles on, as kept on the device.
export const readGroups = (raw: string | null): CoordinatorGroup[] => {
  try { const v = JSON.parse(raw || '[]'); return Array.isArray(v) ? COORDINATOR_GROUPS.filter(g => v.includes(g)) : [] }
  catch { return [] }
}
