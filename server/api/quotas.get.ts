import { ompReadings } from '../utils/ompQuotas'
import { homeQuotaDisplay, readQuotas } from '../utils/quotas'

// Only Home gets the extra readings. The native cache and pacing log stay independent.
export default defineApi(async () => homeQuotaDisplay(await readQuotas(), ompReadings()))
