// The model badge of an OpenCode pane before a model is read from its session: its config's.
import { describe, expect, it } from 'vitest'
import { opencodeModel } from '../server/utils/modelctl'

describe('OpenCode config model', () => {
  it('shows the provider/model of the first config that names one, as it is', () => {
    // The folder's opencode.json says nothing, the user's opencode.jsonc names one.
    expect(opencodeModel(['{"$schema":"https://opencode.ai/config.json"}', '', '{\n  // default\n  "model": "anthropic/claude-sonnet-4-5",\n}']))
      .toEqual({ id: 'anthropic/claude-sonnet-4-5', label: 'anthropic/claude-sonnet-4-5', effort: null, at: null })
    expect(opencodeModel(['{"model":"opencode/big-pickle"}', '{"model":"anthropic/claude-sonnet-4-5"}'])!.label).toBe('opencode/big-pickle')
  })

  it('has none when no config names one', () => {
    expect(opencodeModel(['', 'not json', '{"autoupdate":false}'])).toBeNull()
  })
})
