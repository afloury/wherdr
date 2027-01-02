import { startOmpQuotas } from '../utils/ompQuotas'

export default defineNitroPlugin((nitroApp) => {
  const stop = startOmpQuotas()
  if (stop) nitroApp.hooks.hook('close', stop)
})
