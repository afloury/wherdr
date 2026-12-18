// The project tabs above the coordinators (#1174), set like the machine tabs
// (useMachineBar.ts, utils/machineBar.ts): shown, their style, order and
// groups follow the user across devices; the tab last tapped stays on the device.
// One notion of hidden: a project taken off the tabs is a hidden coordinator,
// the Coordinators section's Hidden group (coordinatorsHidden), on both sides.
import { flag, syncedRef } from './useSyncedSettings'
import { BAR_ALL, groupedBarItems, readBarList, readBarPick, readBarStyle, readProjectGroups } from '~/utils/machineBar'
import { orderKeys } from '#shared/pm/coordinatorOrder'
import { coordinatorOrder, coordinatorsHidden, projectCoordinators } from './useCoordinators'
import type { TabBarModel } from './useMachineBar'

const store = {
  get(k: string) { try { return localStorage.getItem(k) } catch { return null } },
  set(k: string, v: string) { try { localStorage.setItem(k, v) } catch { /* storage unavailable */ } },
}
export const projectBarOn = syncedRef('projectBar', flag.read(true), flag.write)
export const projectBarStyle = syncedRef('projectBarStyle', readBarStyle, v => v)
export const projectBarOrder = syncedRef<string[]>('projectBarOrder', readBarList, v => JSON.stringify(v), { deep: true })
export const projectGroups = syncedRef('projectGroups', readProjectGroups, v => JSON.stringify(v), { deep: true })
export const projectBarSaved = ref<string | null>(readBarPick(store.get('projectBarPick')))
watch(projectBarSaved, (v) => { store.set('projectBarPick', JSON.stringify(v)) })

// Each project with a coordinator (a workspace stands for its members), in the
// Coordinators section's order.
const projectKeys = computed(() => orderKeys(projectCoordinators.value.map(c => c.project), coordinatorOrder.value))
export const projectBarItems = computed(() => groupedBarItems(projectBarOrder.value, projectKeys.value, projectGroups.value)
  .map(id => ({ id, shown: !coordinatorsHidden.value.includes(id) })))
export function resetProjectBar() {
  projectBarOrder.value = []
  coordinatorsHidden.value = []
  projectBarSaved.value = BAR_ALL
}
export const projectBarModel: TabBarModel = {
  on: projectBarOn, style: projectBarStyle, order: projectBarOrder, hidden: coordinatorsHidden, saved: projectBarSaved,
  groups: projectGroups as TabBarModel['groups'], field: 'projects', members: projectKeys, items: projectBarItems,
  label: id => projectCoordinators.value.find(c => c.project === id)?.name || id,
  reset: resetProjectBar,
}
