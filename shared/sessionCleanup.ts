export interface CleanupItem {
  kind: 'checkout' | 'scratch' | 'process'
  name: string
  status: 'kept' | 'cleared' | 'gone'
  reason: string
}

export interface SessionCleanup {
  enabled: boolean
  kept: { machine: string, name: string, reason: string }[]
}
