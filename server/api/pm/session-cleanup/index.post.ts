import { coreAdminDeps } from '../../../utils/coreAdminDeps'
import { setSessionCleanup } from '../../../utils/sessionCleanup/service'
import { pmStore } from '../../../utils/pmStore'

export default defineApi((_event, body) => setSessionCleanup({ ...coreAdminDeps(), store: pmStore() }, body.enabled))
