// ?range=24h|7d|30d[&id=&machine=]: ranking and one coordinator's or task's points.
import { USAGE_RANGES, usageHistoryDays, type UsageRange } from '../../../shared/pm/usageHistory'
import { HerdrError } from '../../utils/herdr'
import { pmStore } from '../../utils/pmStore'
import { usageHistory } from '../../utils/pmUsageHistory'
import { readSettings } from '../../utils/settings'

export default defineApi(async (event) => {
  const q = getQuery(event)
  const range = String(q.range ?? '24h')
  if (!Object.hasOwn(USAGE_RANGES, range)) throw new HerdrError('bad_input', 'Unknown range')
  const recorder = usageHistory()
  recorder.tick(Date.now(), usageHistoryDays(await readSettings()))
  const history = await recorder.read(range as UsageRange, q.id === undefined ? undefined : String(q.id), q.machine === undefined ? undefined : String(q.machine))
  if (history.top.some(x => x.task)) {
    const titles = new Map((await pmStore().tasks()).map(t => [t.id, t.title]))
    for (const x of history.top) if (x.task) x.title = titles.get(x.id)
  }
  return history
})
