import { onTestFinished, vi } from 'vitest'
import * as preference from '../../server/utils/subagentsEnabled'

// The extra argument expands to nothing if the remote machine cannot create its cache.
export const reporterArg = '${_whr:+"$_whr"}'

export function reportSubagents(enabled = true) {
  const setting = vi.spyOn(preference, 'subagentsEnabled').mockReturnValue(enabled)
  onTestFinished(() => { setting.mockRestore() })
}
