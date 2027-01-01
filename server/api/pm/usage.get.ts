// ?project=: the memory and CPU use of its coordinator and its tasks' agents, one line each.
import { pmStore } from '../../utils/pmStore'
import { usageDetail } from '../../utils/pmUsage'

export default defineApi(event => usageDetail(pmStore(), String(getQuery(event).project ?? '')))
