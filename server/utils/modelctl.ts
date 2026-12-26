// Agent models: the current model of a pane, from its transcript or its
// config file.
import path from 'node:path'
import { hasTranscript } from '../../shared/agentKind'
import type { ModelInfo, Pane } from '../../shared/types'
import { transcripts } from './state'
import { machineOfPane } from './machines'
import { AGENT_MODEL_SETTINGS, codexConfigModel, ompModelLabel } from './models'

// OpenCode's config files, the first that names a `model` wins: the folder's own
// (project config overrides the user's), then the user's.
const OPENCODE_PROJECT_FILES = ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json']

// OpenCode names its models `provider/model` ("anthropic/claude-sonnet-4-5"): shown as it is,
// since the provider says who serves it.
export function opencodeModel(texts: string[]): ModelInfo | null {
  for (const t of texts) {
    const id = AGENT_MODEL_SETTINGS.opencode!.read(t)
    if (id) return { id, label: id, effort: null, at: null }
  }
  return null
}

// Gemini CLI: the folder's .gemini/settings.json overrides the user's; `model.name` (or an older
// plain `model`). Labelled as a model read from its session is ("Gemini 2.5 pro").
export function geminiModel(texts: string[]): ModelInfo | null {
  for (const t of texts) {
    const id = AGENT_MODEL_SETTINGS.gemini!.read(t)
    if (id) return { id, label: ompModelLabel(id), effort: null, at: null }
  }
  return null
}

async function readAll(read: (p: string) => Promise<string>, files: string[]): Promise<string[]> {
  return Promise.all(files.map(f => read(f).catch(() => '')))
}

// Codex without a reply yet: the model from its config on the agent's machine.
// OpenCode or Gemini without a model read from its session: the one its config names.
async function fallbackModel(p: Pane): Promise<ModelInfo | null> {
  const m = machineOfPane(p.id)
  if (!m || !m.home) return null
  if (p.agent === 'opencode') {
    const files = [
      ...(p.cwd ? OPENCODE_PROJECT_FILES.map(f => path.posix.join(p.cwd!, f)) : []),
      ...AGENT_MODEL_SETTINGS.opencode!.files.map(f => path.posix.join(m.home!, f)),
    ]
    return opencodeModel(await readAll(f => m.fs.readFile(f), files))
  }
  if (p.agent === 'gemini') {
    const files = [...(p.cwd ? [p.cwd] : []), m.home].map(d => path.posix.join(d, AGENT_MODEL_SETTINGS.gemini!.files[0]!))
    return geminiModel(await readAll(f => m.fs.readFile(f), files))
  }
  if (p.agent !== 'codex') return null
  try { return codexConfigModel(await m.fs.readFile(path.posix.join(m.home, '.codex/config.toml'))) }
  catch { return null }
}

// historyModel: the model a daemon-backed history already read (codexDaemon.ts).
export async function currentModel(p: Pane, historyModel?: ModelInfo | null): Promise<ModelInfo | null> {
  if (!hasTranscript(p.agent) && p.agent !== 'opencode') return null
  // A failed read throws: the state keeps the model it showed (refreshModel).
  return historyModel || (hasTranscript(p.agent) ? await transcripts.model(p) : null) || fallbackModel(p)
}
