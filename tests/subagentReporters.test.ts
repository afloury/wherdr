import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { claudeReporter, ompReporter } from '../server/utils/subagentReporters'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'reporter-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function snapshot() {
  const file = join(root, 'snapshot.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).agents : undefined
}

// Load the emitted modules with local imports and timers, never an installed harness.
function load(source: string, globals = {}) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.CommonJS },
  })
  return runInNewContext(`${outputText}\nexports`, { exports: {}, ...globals })
}

it('omp keeps running descendants and their ancestors only in the active session', () => {
  const refs = [
    { id: 'Lead', status: 'idle', sessionFile: '/sessions/a/lead.jsonl' },
    { id: 'Done', status: 'idle', sessionFile: '/sessions/a/done.jsonl' },
    { id: 'Search', parentId: 'Lead', status: 'running', sessionFile: '/sessions/a/lead/search.jsonl',
      activity: 'Reading /src/index.ts and C:\\src\\file notes', session: { model: { provider: 'demo', id: 'small' } } },
    { id: 'Review', status: 'running', sessionFile: '/sessions/ab/review.jsonl' },
  ]
  const registry = { list: () => refs.map(r => ({ kind: 'sub', ...r })) }
  const imports = {
    '@oh-my-pi/pi-coding-agent': { AgentRegistry: { global: () => registry } },
    'node:fs': { renameSync, rmSync, writeFileSync },
  }
  let tick: (() => void) | undefined
  const reporter = load(ompReporter, {
    require: (name: keyof typeof imports) => imports[name],
    process: { env: { WHERDR_SUBAGENT_DIR: root } },
    setInterval: (fn: () => void) => { tick = fn; return { unref() {} } },
    clearInterval: () => { tick = undefined },
  })
  type Handler = (event: object, context: object) => void
  const hooks: Record<string, Handler> = {}
  reporter.default({ on: (name: string, fn: Handler) => { hooks[name] = fn } })
  function emit(event: string, session: string, kind = 'main') {
    hooks[event]!({}, { agent: { kind }, sessionManager: { getSessionFile: () => `/sessions/${session}.jsonl` } })
  }
  emit('session_start', 'a')
  expect(snapshot()).toEqual(expect.arrayContaining([
    { id: 'Search', parentId: 'Lead', name: 'Search', running: true, activity: 'Reading and notes', model: 'demo/small' },
    { id: 'Lead', name: 'Lead', running: false },
  ]))
  expect(snapshot()).toHaveLength(2)
  emit('session_switch', 'ab')
  emit('session_shutdown', 'a', 'sub')
  expect(snapshot()).toEqual([{ id: 'Review', name: 'Review', running: true }])
  refs.pop()
  tick!()
  expect(snapshot()).toEqual([])
  emit('session_shutdown', 'ab')
  tick?.()
  expect(snapshot()).toBeUndefined()
})

it.each(['clear', 'resume'])('Claude forgets the old roster on %s and drains pending writes on exit', async (reason) => {
  const roster = [
    { id: 'p', name: 'Plan', status: 'completed' },
    { id: 'c', parentId: 'p', name: '/src/private', type: 'Explore', description: 'Inspect C:\\src\\file imports', status: 'running' },
    { id: 'd', name: 'Done', status: 'completed' },
  ]
  type Tick = () => Promise<void>
  let tick: Tick | undefined
  const host = {
    agent: { list: async () => roster },
    clock: {
      now: Date.now,
      every: (_ms: number, fn: Tick) => { tick = fn; return { cancel: () => { tick = undefined } } },
    },
    plugin: { root },
    fs: { write: writeFileSync, rename: renameSync, remove: rmSync },
  }
  type Handler = (api: typeof host, event: object, next: (e: object) => object) => Promise<object>
  const hooks: Record<string, Handler> = {}
  load(claudeReporter).register((name: string, fn: Handler) => { hooks[name] = fn })
  const emit = (name: string, event = {}) => hooks[name]!(host, event, e => e)
  await emit('session.start')
  await setImmediate() // The initial publish is deliberately detached.
  expect(snapshot()).toEqual(expect.arrayContaining([
    { id: 'c', parentId: 'p', name: 'Explore', activity: 'Inspect imports', running: true },
    { id: 'p', name: 'Plan', running: false },
  ]))
  expect(snapshot()).toHaveLength(2)
  const pending = tick!()
  await emit('session.end', { reason })
  await pending
  expect(snapshot()).toEqual([])
  roster.push({ id: 'n', name: 'Review', status: 'running' })
  await tick!()
  expect(snapshot()).toEqual([{ id: 'n', name: 'Review', running: true }])
  const last = tick!()
  await emit('session.end', { reason: 'exit' })
  await last
  await tick?.()
  expect(snapshot()).toBeUndefined()
})
