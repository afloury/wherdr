import { onSettingsChange, readSettings } from './settings'

// Polls and launches share one switch. Stay off until the initial read completes;
// a change from a device while it is in flight takes precedence.
let enabled: boolean | undefined
export const subagentsEnabled = () => enabled === true

export function watchSubagentSetting() {
  onSettingsChange((patch) => {
    if ('showSubagents' in patch) enabled = patch.showSubagents === '1'
  })
  void readSettings().then((settings) => { enabled ??= settings.showSubagents === '1' })
}
