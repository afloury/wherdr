import type { RootPane } from './records'

export type IdleRoot = RootPane & { pid: number }

export interface CleanupContext {
  exec: (script: string, args: string[], timeoutSeconds?: number) => Promise<{ code: number | null, out: string, err: string }>
  home: string
  ownerPid?: number
  terminalPids?: () => Promise<number[]>
  rebuildable?: string[]
  inUse: (path: string, workspace?: string, root?: IdleRoot) => Promise<string | undefined>
  canApply: () => Promise<boolean>
  note?: (message: string) => void
}
