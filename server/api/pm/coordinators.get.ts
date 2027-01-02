// Each project's coordinator: its default agent, the agent of its kept
// conversation, its terminal and the template change waiting for the user.
import { coreAdminDeps } from '../../utils/coreAdminDeps'
import { coordinatorsView } from '../../utils/pmCoordinator'
import { hearsWakes } from '../../utils/pmCoordinatorRest'
import { pmStore } from '../../utils/pmStore'

export default defineApi(async () => {
  const store = pmStore(), rows = await coordinatorsView(store, coreAdminDeps().machines())
  return Promise.all(rows.map(async c =>
    (!c.main && !c.terminal && await hearsWakes(store, c.project) ? { ...c, startable: true } : c)))
})
