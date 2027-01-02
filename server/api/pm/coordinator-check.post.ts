// { project }: Check delivery, whether the first message that may have arrived is in its
// conversation. Its own route, which never sends or starts anything.
import { checkFirst } from '../../utils/coordinatorFirst'
import { coreAdminDeps } from '../../utils/coreAdminDeps'
import { pmStore } from '../../utils/pmStore'

export default defineApi((_event, body) => checkFirst({ ...coreAdminDeps(), store: pmStore() }, String(body.project)))
