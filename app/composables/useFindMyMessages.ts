import { flag, syncedRef } from './useSyncedSettings'

export const jumpMyMessages = syncedRef('jumpMyMessages', flag.read(false), flag.write)
export const pinMyMessage = syncedRef('pinMyMessage', flag.read(false), flag.write)
export const myMessageRail = syncedRef('myMessageRail', flag.read(false), flag.write)
export const findMyMessages = computed(() => jumpMyMessages.value || pinMyMessage.value || myMessageRail.value)
