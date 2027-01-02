import { flag, syncedRef } from './useSyncedSettings'

export const showSubagents = syncedRef('showSubagents', raw => raw === '1', flag.write)
