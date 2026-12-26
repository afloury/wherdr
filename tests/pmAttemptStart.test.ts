import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { PmStore } from '../server/utils/pmStore'
import { DEFAULT_AUTOPILOT, limitsLeft } from '../shared/pm/autopilot'
import { Race, two, type Term } from './helpers/attemptRace'

let r: Race, n = 0, store: PmStore, terms: Record<string, Term>
const { deps, start, tick, task, states, says, live } = Object.fromEntries((['deps', 'start', 'tick', 'task', 'states', 'says', 'live'] as const).map(k => [k, (...a: unknown[]) => (r[k] as (...a: unknown[]) => unknown)(...a)])) as unknown as Race
beforeEach(async () => { r = await new Race(`s${++n}`).open(); ({ store, terms } = r) })
afterEach(() => r.close())

it('two run side by side; the third waits for room, then starts at the same commit though the base moved', async () => {
  const from = r.git(r.elsewhere, 'rev-parse', 'main'), before = (await task()).step
  await start(3, [...two, { agent: 'claude', model: 'sonnet' }])
  expect([await states(), live(), (await task()).held]).toEqual([['working', 'working', 'held'], ['t1', 't2'], expect.stringMatching(/^Attempt C: .+/)])
  expect([terms.t1!.line, terms.t2!.line].map(l => /opus|gpt-5/.exec(l)?.[0])).toEqual(['opus', 'gpt-5'])
  expect(limitsLeft(DEFAULT_AUTOPILOT, await store.tasks(), await store.runs(), Date.now())).toMatchObject({ started: 1, working: 3 })
  r.moveBase()
  await tick(); await tick()
  expect([await states(), live()]).toEqual([['working', 'working', 'held'], ['t1', 't2']]) // neither ends as a second worker
  says('t1', 'done'); await tick()
  expect([await states(), live(), (await task()).held]).toEqual([['ready', 'working', 'working'], ['t2', 't3'], undefined])
  for (const [a, name] of [['t1', 'CO-1'], ['t2', 'CO-1.b'], ['t3', 'CO-1.c']] as const) {
    expect([path.basename(terms[a]!.cwd), r.git(terms[a]!.cwd, 'rev-parse', 'HEAD')]).toEqual([name, from])
    expect(spawnSync('git', ['push', 'origin', 'HEAD'], { cwd: terms[a]!.cwd, env: { ...process.env, ...terms[a]!.env } }).status).not.toBe(0)
  }
  expect(before).toBeUndefined()
  expect(fs.readFileSync(path.join(r.root, '.wherdr/pm/tasks/CO-1.b/instructions.md'), 'utf8')).toContain('## Attempt B of 3')
}, 60_000)

it('on a machine too small for the task, one runs at a time', async () => {
  r.ram = 2; await start()
  expect([await states(), (await task()).held]).toEqual([['working', 'held'], 'Attempt B: Waits for another attempt to end: no machine has room for two'])
  says('t1', 'done'); await tick()
  expect(await states()).toEqual(['ready', 'working'])
})
