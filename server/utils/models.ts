// Agent models: read from transcripts (Claude: `message.model`
// of replies and local "Set model to …" output of /model; Codex:
// `turn_context`), readable labels, and the model shown on screen (Claude's
// header, Codex's status line, omp's status line). "omp/provider/model" →
// readable label "Model" (ompModelLabel), never Claude's.
import type { ModelInfo } from '../../shared/types'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any

const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s)

// claude-opus-5-5 → "Opus 5.5", claude-haiku-4-5-20251001 → "Haiku 4.5",
// claude-3-5-sonnet-20241022 → "Sonnet 3.5", claude-fable-5-1[1m] → "Fable 5.1 (1M)".
export function claudeModelLabel(id: string): string {
  const m = String(id || '').trim()
  const oneM = /\[1m\]$/i.test(m)
  const parts = m.replace(/\[[^\]]*\]$/, '').replace(/^claude-/i, '').split('-').filter(Boolean)
  const words = parts.filter(x => !/^\d+$/.test(x))
  const nums = parts.filter(x => /^\d{1,2}$/.test(x)) // dates (20251001) are ignored
  if (!words.length) return m
  const label = `${words.map(cap).join(' ')}${nums.length ? ' ' + nums.join('.') : ''}`
  return oneM ? `${label} (1M)` : label
}

// gpt-6-sol → "GPT-6-Sol", gpt-5.6-terra → "GPT-5.6-Terra", o3 → "o3".
export function codexModelLabel(id: string): string {
  const m = String(id || '').trim()
  if (!/^gpt-/i.test(m)) return m
  return m.split('-').map((x, i) => (i === 0 ? 'GPT' : cap(x))).join('-')
}

// omp id ("provider/model", sometimes "provider/vendor/model") → readable
// label: Claude's own naming for "claude-*" ids ("Opus 5.5"), otherwise
// family from the letters before the first digit then the version
// ("openrouter/z-ai/glm-5.3-flash" → "Glm 5.3 flash", "web/exa" → "exa").
export function ompModelLabel(id: string): string {
  const parts = String(id || '').trim().split('/').filter(Boolean)
  if (!parts.length) return String(id || '')
  const name = parts[parts.length - 1]!
  if (/^claude-/i.test(name)) return claudeModelLabel(name)
  const at = name.search(/\d/)
  if (at <= 0) return name
  const family = cap(name.slice(0, at).replace(/[-_]+$/, '').replace(/-/g, ' '))
  const ver = name.slice(at).replace(/[-_]+/g, ' ').trim()
  return ver ? `${family} ${ver}` : family
}

// Label from a /model menu or output: "Opus 5 (1M context) (default)" → "Opus 5 (1M)".
export function cleanModelName(s: string): string {
  return String(s || '')
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/✔/g, '')
    .replace(/\s*\((?:default|current)\)/gi, '')
    .replace(/\(1M context\)/i, '(1M)')
    .replace(/\s+/g, ' ')
    .trim()
}

// Local /model output: "Set model to `Sonnet 5` for this session only",
// "Set model to `Opus 5 (1M context) (default)` and saved as…", "Kept model as `Opus 5.5`".
const SET_RE = /(?:Set model to|Kept model as)\s+`([^`]+)`/

// omp transcript (~/.omp/agent/sessions/…jsonl) and pi transcript
// (~/.pi/agent/sessions/…jsonl when `pi` is true): the model in effect comes
// from "model_change" entries ("role": "temporary" = session-only switch,
// "default" = the picker's role choice; pi uses "modelId"), else the "model"
// of the last assistant message (omp leaves `effort` undefined there; pi also
// stamps "thinkingLevel"). The thinking level comes from "thinking_level_change"
// entries, written on every change (⇧⇥ cycle, model switch): "configured" is
// the level chosen ("auto", "off", "high"…), "thinkingLevel" the one in effect
// ("auto" resolves it per turn).
export function ompModelFromLine(line: string, pi = false): ModelInfo | null {
  if (!line.includes('"model"') && !(pi && line.includes('"modelId"')) && !line.includes('"thinkingLevel"')) return null
  let d: Json
  try { d = JSON.parse(line) }
  catch { return null }
  if (d.type === 'model_change') {
    const id = typeof d.model === 'string' && d.model ? d.model
      : pi && typeof d.modelId === 'string' && d.modelId ? d.modelId : null
    if (id) return { id, label: ompModelLabel(id), at: d.timestamp || null }
  }
  if (d.type === 'thinking_level_change') {
    const level = typeof d.configured === 'string' && d.configured ? d.configured
      : typeof d.thinkingLevel === 'string' && d.thinkingLevel ? d.thinkingLevel : null
    const resolved = level === 'auto' && typeof d.thinkingLevel === 'string' && d.thinkingLevel !== 'auto' ? d.thinkingLevel : null
    return { id: null, label: '', effort: level, ...(resolved ? { effortResolved: resolved } : {}), at: d.timestamp || null }
  }
  if (d.type === 'message' && d.message && d.message.role === 'assistant') {
    const id = d.message.model
    if (typeof id !== 'string' || !id) return null
    const effort = pi && typeof d.message.thinkingLevel === 'string' && d.message.thinkingLevel ? d.message.thinkingLevel : undefined
    return { id, label: ompModelLabel(id), ...(effort !== undefined ? { effort } : {}), at: d.timestamp || null }
  }
  return null
}

// omp: model and thinking level, merged field by field — the newer one wins
// for each; `at` is the most recent of both. Partial values: `label` '' = no
// model seen yet, `effort` undefined = no level seen yet.
export function mergeOmpModel(newer: ModelInfo | null, older: ModelInfo | null): ModelInfo | null {
  if (!newer || !older) return newer || older
  const model = newer.label ? newer : older
  const level = newer.effort !== undefined ? newer : older
  const [a, b] = [newer.at || null, older.at || null]
  return {
    id: model.id,
    label: model.label,
    effort: level.effort,
    ...(level.effortResolved ? { effortResolved: level.effortResolved } : {}),
    at: !a || (b && b > a) ? b : a,
  }
}

export const ompModelComplete = (m: ModelInfo | null) => Boolean(m && m.label && m.effort !== undefined)

// Latest model and latest thinking level of a block of omp lines (partial).
export function ompLastModel(lines: string[], pi = false): ModelInfo | null {
  let acc: ModelInfo | null = null
  for (let i = lines.length - 1; i >= 0 && !ompModelComplete(acc); i--) {
    acc = mergeOmpModel(acc, ompModelFromLine(lines[i]!, pi))
  }
  return acc
}

// Partial omp info → what callers get: no model = nothing, no level = null.
export const ompModelResult = (m: ModelInfo | null): ModelInfo | null => (m && m.label ? { ...m, effort: m.effort ?? null } : null)

// Model carried by a transcript line (null if it says nothing about it).
export function modelFromLine(line: string, kind: string | null): ModelInfo | null {
  if (!line) return null
  if (kind === 'omp' || kind === 'pi') return ompModelFromLine(line, kind === 'pi')
  if (kind === 'cmd') {
    // Command Code: "model_change" records, else the model stamped on the
    // latest assistant message. Malformed entries say nothing; the most
    // recent valid one wins (see lastModel).
    if (!line.includes('"model"')) return null
    let cd: Json
    try { cd = JSON.parse(line) }
    catch { return null }
    const cid = cd?.type === 'model_change' ? cd.model
      : cd?.type === 'message' && cd.message?.role === 'assistant' ? cd.model : null
    return typeof cid === 'string' && cid.trim()
      ? { id: cid, label: cleanModelName(cid), at: typeof cd.timestamp === 'string' ? cd.timestamp : null } : null
  }
  if (kind === 'codex') {
    if (!line.includes('"turn_context"')) return null
    let d: Json
    try { d = JSON.parse(line) }
    catch { return null }
    if (d.type !== 'turn_context' || !d.payload || !d.payload.model) return null
    const p = d.payload
    const effort = p.effort || (p.collaboration_mode && p.collaboration_mode.settings && p.collaboration_mode.settings.reasoning_effort) || null
    return { id: String(p.model), label: codexModelLabel(String(p.model)), effort, at: d.timestamp || null }
  }
  const setHit = line.includes('Set model to') || line.includes('Kept model as')
  if (!setHit && !line.includes('"model"')) return null
  let d: Json
  try { d = JSON.parse(line) }
  catch { return null }
  if (d.isSidechain) return null
  if (d.type === 'assistant' && d.message && typeof d.message.model === 'string') {
    const id = d.message.model
    if (!id || id.startsWith('<')) return null // "<synthetic>": error, interruption
    return { id, label: claudeModelLabel(id), effort: typeof d.effort === 'string' ? d.effort : null, at: d.timestamp || null }
  }
  if (setHit && (d.type === 'user' || d.type === 'system')) {
    const c = d.type === 'user' ? d.message && d.message.content : d.content
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x: Json) => (x && x.text) || '').join('\n') : ''
    const m = text.match(SET_RE)
    if (!m || !text.includes('local-command-stdout')) return null
    const label = cleanModelName(m[1]!)
    return label ? { id: null, label, at: d.timestamp || null } : null
  }
  return null
}

// Last known model of a block of lines (the most recent wins).
export function lastModel(lines: string[], kind: string | null): ModelInfo | null {
  if (kind === 'omp' || kind === 'pi') return ompModelResult(ompLastModel(lines, kind === 'pi'))
  for (let i = lines.length - 1; i >= 0; i--) {
    const r = modelFromLine(lines[i]!, kind)
    if (r) return r
  }
  return null
}

// The default model in each agent's own settings (Alfred's sheet says what it runs on):
// its files (from the home folder, the first one that names a model wins) and how
// each one names it. Amp has no model setting (its mode picks the model): none.
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
// JSONC (OpenCode's opencode.jsonc): drop // and /* */ comments and trailing commas,
// strings kept as they are.
const stripJsonc = (text: string) => String(text || '')
  .replace(/("(?:[^"\\\n]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_m, q) => q ?? '')
  .replace(/("(?:[^"\\\n]|\\.)*")|,(\s*[}\]])/g, (_m, q, end) => q ?? end)
const jsonAt = (...keys: string[][]) => (text: string) => {
  let d: unknown
  try { d = JSON.parse(stripJsonc(text)) }
  catch { return null }
  for (const k of keys) {
    const v = str(k.reduce<unknown>((o, x) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[x] : undefined), d))
    if (v) return v
  }
  return null
}
const tomlTop = (key: string) => (text: string) => {
  const m = String(text || '').split(/^\s*\[/m)[0]!.match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"]+)"`, 'm'))
  return m ? str(m[1]) : null
}
// omp's config.yml: `modelRoles:` then an indented `default: provider/model`.
const ompRole = (text: string) => {
  const m = String(text || '').match(/^modelRoles:\s*\n((?:[ \t]+.*\n?)*)/m)
  const d = m?.[1]!.match(/^[ \t]+default:[ \t]*["']?([^"'\n#]+?)["']?[ \t]*(?:#.*)?$/m)
  return d ? str(d[1]) : null
}
// Other agents' ids as the user wrote them, but Claude's and OpenAI's in their usual labels.
const idLabel = (id: string) => {
  const n = id.split('/').pop()!
  return /^claude-/i.test(n) ? claudeModelLabel(n) : /^gpt-/i.test(n) ? codexModelLabel(n) : id
}
export const AGENT_MODEL_SETTINGS: Record<string, { files: string[], read: (text: string) => string | null, label: (id: string) => string }> = {
  claude: { files: ['.claude/settings.json'], read: jsonAt(['model']), label: claudeModelLabel },
  codex: { files: ['.codex/config.toml'], read: tomlTop('model'), label: codexModelLabel },
  omp: { files: ['.omp/agent/config.yml'], read: ompRole, label: ompModelLabel },
  pi: { files: ['.pi/agent/settings.json'], read: jsonAt(['defaultModel']), label: idLabel },
  opencode: { files: ['.config/opencode/opencode.json', '.config/opencode/opencode.jsonc', '.config/opencode/config.json'], read: jsonAt(['model']), label: idLabel },
  kimi: { files: ['.kimi/config.toml', '.kimi/config.json'], read: t => tomlTop('default_model')(t) ?? jsonAt(['default_model'])(t), label: idLabel },
  gemini: { files: ['.gemini/settings.json'], read: jsonAt(['model', 'name'], ['model']), label: idLabel },
  qwen: { files: ['.qwen/settings.json'], read: jsonAt(['model', 'name'], ['model']), label: idLabel },
  copilot: { files: ['.copilot/config.json'], read: jsonAt(['model']), label: idLabel },
  droid: { files: ['.factory/settings.json'], read: jsonAt(['model']), label: idLabel },
}
// An agent's default model, as a label, from its settings files' texts (in AGENT_MODEL_SETTINGS order).
export function settingsModel(program: string, texts: string[]): string | null {
  const s = AGENT_MODEL_SETTINGS[program]
  for (const t of s ? texts : []) { const id = s!.read(t); if (id) return s!.label(id) }
  return null
}

// Codex: default model and effort (~/.codex/config.toml, top-level keys).
export function codexConfigModel(toml: string): ModelInfo | null {
  const top = String(toml || '').split(/^\s*\[/m)[0]!
  const m = top.match(/^\s*model\s*=\s*"([^"]+)"/m)
  if (!m) return null
  const e = top.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m)
  return { id: m[1]!, label: codexModelLabel(m[1]!), effort: e ? e[1]! : null, at: null }
}
