// The model badge of an OpenCode pane: the provider/model its session or config names, carried
// in the state's pane (paneModels.ts) for the header pill.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { currentModel, geminiModel, opencodeModel } from '../server/utils/modelctl'
import { createPaneModels } from '../server/utils/paneModels'
import type { ModelInfo, Pane } from '../shared/types'

const pane = (id: string, agent: string, cwd: string): Pane =>
  ({ id, workspace: 'w1', tab: 'w1:t1', tabLabel: null, agent, name: null, label: null, status: 'idle', title: null, cwd, agentSession: null, coreAddress: id }) as Pane
const model = (id: string): ModelInfo => ({ id, label: id, effort: null, at: null })

describe('OpenCode config model', () => {
  it('shows the provider/model of the first config that names one, as it is', () => {
    // The folder's opencode.json says nothing, the user's opencode.jsonc names one.
    expect(opencodeModel(['{"$schema":"https://opencode.ai/config.json"}', '', '{\n  // default\n  "model": "anthropic/claude-sonnet-4-5",\n}']))
      .toEqual(model('anthropic/claude-sonnet-4-5'))
    expect(opencodeModel(['{"model":"opencode/big-pickle"}', '{"model":"anthropic/claude-sonnet-4-5"}'])!.label).toBe('opencode/big-pickle')
  })

  it('has none when no config names one', () => {
    expect(opencodeModel(['', 'not json', '{"autoupdate":false}'])).toBeNull()
  })
})

describe('Gemini settings model', () => {
  it('takes the folder’s model.name over the user’s, labelled as its session’s', () => {
    expect(geminiModel(['{"model":{"name":"gemini-2.5-flash"}}', '{"model":{"name":"gemini-2.5-pro"}}']))
      .toEqual({ id: 'gemini-2.5-flash', label: 'Gemini 2.5 flash', effort: null, at: null })
    // An older plain "model", in the user's file; a folder's settings without one.
    expect(geminiModel(['{"ui":{"theme":"Default"}}', '{\n  // comment\n  "model": "gemini-3-pro-preview",\n}'])!.id).toBe('gemini-3-pro-preview')
    expect(geminiModel(['', '{"model":{"maxSessionTurns":5}}'])).toBeNull()
  })
})

describe('the model in an OpenCode pane’s state', () => {
  it('reaches the pane from the folder’s opencode.json, with no transcript', async () => {
    const project = mkdtempSync(path.join(tmpdir(), 'hw-oc-project-'))
    writeFileSync(path.join(project, 'opencode.json'), '{"model":"opencode/big-pickle"}')
    const changed = vi.fn()
    const models = createPaneModels({ read: p => currentModel(p), changed })
    const first = [pane('w1:p1', 'opencode', project), pane('w1:p2', 'claude', project)]
    models.apply(first)
    expect(first[0]!.model).toBeUndefined() // read in the background, never holding the poll
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
    const next = [pane('w1:p1', 'opencode', project), pane('w1:p2', 'claude', project)]
    models.apply(next)
    expect(next[0]!.model).toEqual(model('opencode/big-pickle'))
    expect(next[1]!.model).toBeUndefined()
  })

  it('reads again after 30 s, keeps the model on a failed read, starts over in another folder', async () => {
    const clock = { at: 0 }
    const read = vi.fn(async (p: Pane) => model(`opencode/${path.basename(p.cwd!)}`))
    const models = createPaneModels({ read, now: () => clock.at })
    const fill = async (cwd: string) => { const ps = [pane('w1:p1', 'opencode', cwd)]; models.apply(ps); await Promise.resolve(); await new Promise(r => setTimeout(r)); return ps[0]!.model }
    await fill('/srv/a')
    expect((await fill('/srv/a'))?.label).toBe('opencode/a')
    expect(read).toHaveBeenCalledTimes(1)
    clock.at += 30_000
    read.mockRejectedValueOnce(new Error('machine asleep'))
    await fill('/srv/a')
    expect(read).toHaveBeenCalledTimes(2)
    expect((await fill('/srv/a'))?.label).toBe('opencode/a')
    // Another folder: its own config, nothing shown until it is read.
    expect(await fill('/srv/b')).toBeUndefined()
    expect((await fill('/srv/b'))?.label).toBe('opencode/b')
  })
})
