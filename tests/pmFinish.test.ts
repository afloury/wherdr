import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { askedLines } from '../shared/askedLines'
import { decisionEvent, type Decision } from '../shared/pm/decisions'
import { tellCardOutcome } from '../server/utils/cardOutcome'
import { noteTurn } from '../server/utils/coordinatorTurn'
import { decisionsTick, resetDecisionsTold } from '../server/utils/pmDecisions'
import { asksNotTold, finishOf, userWroteTo } from '../server/utils/pmFinish'
import { createPmStore, type PmStore } from '../server/utils/pmStore'

let dir = '', store: PmStore, clock = 1000
beforeEach(async () => {
  vi.spyOn(Date, 'now').mockImplementation(() => ++clock)
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-finish-'))
  store = createPmStore(dir)
  await store.setEnabled(true)
  await fs.writeFile(store.files.projects, JSON.stringify({ v: 1, projects: [{ key: 'GH', name: 'Website', machine: '', path: '/src/gh', template: 'github', addedAt: 1 }] }))
  await store.saveCoordinator({ project: 'GH', tokenHash: '', terminal: 't1' })
})
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(dir, { recursive: true, force: true }) })
const card = (...lines: string[]) => `Two ways.\n\n\`\`\`wherdr\n${lines.join('\n')}\n\`\`\`\n`
const ends = (text = 'Done.') => finishOf(store, 't1', undefined, async () => text)
const PORT = 'choices "Port 80" | "Port 81"'

it('reads the questions of a message\'s cards, not of other blocks', () => {
  expect(askedLines(`${card('questions', '1 "Which one?" | "A" | "B"', '2 "When?" | "Now" | "Later"')}\n\`\`\`sh\nchoices "x"\n\`\`\`\n${card('task CO-1')}`))
    .toEqual(['"Which one?" | "A" | "B"', '"When?" | "Now" | "Later"'])
  expect(askedLines('Shall I go on?')).toEqual([])
})

it('a coordinator finished answering the user once per message; woken by wherdr or another agent, it did not', async () => {
  await noteTurn(store, 'GH', 'wake')
  expect(await ends()).toEqual({ event: 'scheduled' })
  // Noted, then refused: nothing was typed, so the wake after it answers nobody.
  await noteTurn(store, 'GH', 'user', 'How is it going?')
  expect(await ends()).toEqual({ event: 'scheduled' })
  await userWroteTo(store, 't1')
  // A wake typed before the answer was told does not hide it.
  await noteTurn(store, 'GH', 'wake')
  expect(await ends()).toEqual({ event: 'finished' })
  expect(await ends()).toEqual({ event: 'scheduled' }) // `hc send` from another agent: no turn noted
  await noteTurn(store, 'GH', 'relay', 'Alfred says')
  expect(await ends()).toEqual({ event: 'scheduled' })
})

it('a woken coordinator that ends with a question asks it, once while it stays open', async () => {
  await noteTurn(store, 'GH', 'wake')
  expect(await ends(card(PORT))).toMatchObject({ event: 'ask', or: 'scheduled' })
  await noteTurn(store, 'GH', 'wake')
  expect(await ends(card(PORT))).toBeNull()
  expect(await ends()).toEqual({ event: 'scheduled' })
  // Repeated after a restart, and by a save from an older copy of the record.
  const old = (await store.coordinator('GH'))!
  await store.saveCoordinator({ ...old, pushed: undefined })
  expect(await finishOf(createPmStore(dir), 't1', undefined, async () => card(PORT))).toBeNull()
  // A new question beside it is told; an answer closes both.
  expect(await ends(card(PORT, 'choices "Ship it"'))).toMatchObject({ event: 'ask', or: 'scheduled' })
  // A refused message leaves the question open, a delivered one closes it.
  await noteTurn(store, 'GH', 'user', 'Port 80')
  expect(await ends(card(PORT))).toBeNull()
  await userWroteTo(store, 't1')
  expect(await ends(card(PORT))).toMatchObject({ event: 'ask', or: 'finished' })
})

const YES_NO = 'choices "Yes" | "No"'
const asks = (question: string) => ends(`${question}\n\n\`\`\`wherdr\n${YES_NO}\n\`\`\`\n`)

it('another question with the same options is told; the same one said again is not', async () => {
  await noteTurn(store, 'GH', 'wake')
  expect(await asks('Merge PR #1 now?')).toMatchObject({ event: 'ask', or: 'scheduled' })
  await noteTurn(store, 'GH', 'wake')
  expect(await asks('Delete the production branch?')).toMatchObject({ event: 'ask', or: 'scheduled' })
  expect(await asks('Merge  PR #1\nnow?')).toBeNull()
})

it('a new conversation starts with nothing told; a Make Home undo keeps what was', async () => {
  expect(await asks('Merge PR #1 now?')).toMatchObject({ event: 'ask' })
  const rec = (await store.coordinator('GH'))!
  await store.restoreCoordinator({ ...rec, pushed: undefined, wroteAt: undefined })
  expect(await asks('Merge PR #1 now?')).toBeNull()
  await store.saveCoordinator({ ...rec, terminal: 't2' })
  expect(await finishOf(store, 't2', undefined, async () => `Merge PR #1 now?\n\n\`\`\`wherdr\n${YES_NO}\n\`\`\``)).toMatchObject({ event: 'ask', or: 'scheduled' })
})

it('a finish read while its conversation was replaced leaves the new one\'s record alone', async () => {
  let said = (_: string) => {}
  const old = finishOf(store, 't1', undefined, () => new Promise<string>((r) => { said = r }))
  await new Promise(r => setTimeout(r, 0))
  await store.saveCoordinator({ ...(await store.coordinator('GH'))!, terminal: 't2' })
  await userWroteTo(store, 't2')
  said(`Merge PR #1 now?\n\n\`\`\`wherdr\n${YES_NO}\n\`\`\``)
  expect(await old).toMatchObject({ event: 'ask', or: 'scheduled' })
  expect(await finishOf(store, 't2', undefined, async () => `Merge PR #1 now?\n\n\`\`\`wherdr\n${YES_NO}\n\`\`\``)).toMatchObject({ event: 'ask', or: 'finished' })
})

it('a click on its card is answered like a message; with projects switched off, a finish answers nobody', async () => {
  await tellCardOutcome({ call: (async () => ({ state: 'idle' })) as never, store }, 'GH', 'Applied')
  expect(await ends()).toEqual({ event: 'finished' })
  await userWroteTo(store, 't1')
  await store.setEnabled(false)
  expect(await ends()).toEqual({ event: 'scheduled' })
  expect(await ends()).toEqual({ event: 'scheduled' })
  expect(await asks('Merge PR #1 now?')).toMatchObject({ event: 'ask', or: 'scheduled' })
})

it('tells a task\'s agent, an automation\'s and the user\'s own apart', async () => {
  const task = await store.addTask({ project: 'GH', title: 'Fix it', type: 'simple' })
  const of = (id?: string) => finishOf(store, 't9', id ? { 'wherdr.task': id } : {}, async () => '')
  expect(await of(task.id)).toEqual({ event: 'task-finished' })
  await store.saveTask({ ...task, auto: 'nightly' })
  expect(await of(task.id)).toEqual({ event: 'scheduled' })
  expect(await of()).toEqual({ event: 'finished' })
})

it('gives each waiting decision its type', () => {
  const type = (group: Decision['group'], failed?: true) => decisionEvent({ group, failed })
  expect([type('agent'), type('proposal'), type('arbitrate'), type('step'), type('step', true), type('stopped'), type('overdue'), type('coordinator')])
    .toEqual(['ask', 'ask', 'review', 'review', 'stuck', 'stuck', 'stuck', 'stuck'])
})

it('leaves a decision of a type switched off out of the grouped push', async () => {
  resetDecisionsTold()
  const notify = vi.fn(async () => {})
  const task = await store.addTask({ project: 'GH', title: 'Fix it', type: 'simple' })
  const waits = { ...task, state: 'waiting' as const, waitKind: 'question' as const, waiting: 'Which port?' }
  const tick = async (t: typeof task, ...types: string[]) => { await store.saveTask(t); await decisionsTick(store, notify, async (_, e) => types.includes(e)) }
  await tick(task)
  await tick(waits, 'review')
  expect(notify).not.toHaveBeenCalled()
  await tick(task)
  await tick(waits, 'ask')
  expect(notify).toHaveBeenCalledTimes(1)
})
