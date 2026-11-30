// Claude Code's background jobs (WHR-625): the list from its transcript, their output, Stop through its dialog.
import { describe, expect, it } from 'vitest'
import { agentTail, dialogSelection, namesJob, parseClaudeJobs, readClaudeJobs, shellTail, stopClaudeJob } from '../server/utils/claudeJobs'
import type { MachineFs } from '../server/utils/fsx'

const DIR = '/home/user/project/.tmp/session-1/tasks'
const at = (s: number) => `2026-01-01T00:00:${String(s).padStart(2, '0')}.000Z`
const use = (id: string, name: string, input: object) => JSON.stringify({ type: 'assistant', timestamp: at(1), message: { content: [{ type: 'tool_use', id, name, input }] } })
const result = (id: string, text: string, s = 2) => JSON.stringify({ type: 'user', timestamp: at(s), message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] } })
const ended = (id: string, status: string) => JSON.stringify({ type: 'queue-operation', content: `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n</task-notification>` })
const userText = (text: string, s = 3) => JSON.stringify({ type: 'user', timestamp: at(s), message: { content: text } })

const TRANSCRIPT = [
  use('t1', 'Bash', { command: 'npm run build', run_in_background: true }),
  result('t1', `Command running in background with ID: b1. Output is being written to: ${DIR}/b1.output. You will be notified when it completes.`),
  use('t2', 'Agent', { description: 'Review the parser', run_in_background: true }),
  result('t2', [{ type: 'text', text: `Async agent launched successfully.\nagentId: a2 (internal ID)\noutput_file: ${DIR}/a2.output\nDo NOT Read it.` }] as unknown as string),
  use('t3', 'Bash', { command: 'sleep 9', run_in_background: true }),
  result('t3', `Command running in background with ID: b3. Output is being written to: ${DIR}/b3.output.`),
  ended('b3', 'completed'),
  userText('<bash-input>tail -f app.log</bash-input>'),
  userText(`<bash-stdout>Command was manually backgrounded by user with ID: b4. Output is being written to: ${DIR}/b4.output.</bash-stdout><bash-stderr></bash-stderr>`, 4),
  use('t5', 'Monitor', { description: 'CI checks' }),
  result('t5', 'Monitor started (task b5, expires in 5m).'),
  use('t6', 'Bash', { command: 'cat /etc/passwd', run_in_background: true }),
  result('t6', 'Command running in background with ID: b6. Output is being written to: /etc/passwd.'),
  use('t7', 'TaskStop', { task_id: 'b6' }),
  result('t7', 'Stopped'),
]

describe('Claude Code background jobs', () => {
  it('lists the running ones, newest first, from the Bash, Agent and Monitor calls and a "!" sent to the background', () => {
    expect(parseClaudeJobs(TRANSCRIPT)).toEqual([
      { id: 'b5', kind: 'monitor', command: 'CI checks', file: `${DIR}/b5.output`, startedAt: Date.parse(at(2)) },
      { id: 'b4', kind: 'shell', command: 'tail -f app.log', file: `${DIR}/b4.output`, startedAt: Date.parse(at(4)) },
      { id: 'a2', kind: 'agent', command: 'Review the parser', file: `${DIR}/a2.output`, startedAt: Date.parse(at(2)) },
      { id: 'b1', kind: 'shell', command: 'npm run build', file: `${DIR}/b1.output`, startedAt: Date.parse(at(2)) },
    ])
  })

  it('reads a shell\'s last lines (colors, carriage returns, a cut first line) and an agent\'s latest words and calls', () => {
    expect(shellTail('rtial\nstep 1\n\x1b[32mok\x1b[0m\n10%\r50%\r100%\n\n', true)).toEqual(['step 1', 'ok', '100%'])
    const agent = [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Reading the parser.' }, { type: 'tool_use', name: 'Read', input: { file_path: '~/project/a.ts' } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'file text' }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test\n--run' } }] } }),
    ].join('\n')
    expect(agentTail(agent, false)).toEqual(['Reading the parser.', 'Read ~/project/a.ts', 'Bash npm test'])
  })

  it('reads the jobs with their output from the machine\'s files', async () => {
    const files: Record<string, string> = { '/t.jsonl': TRANSCRIPT.join('\n'), [`${DIR}/b1.output`]: 'compiling\ndone\n' }
    const fs = {
      stat: async (p: string) => { if (!(p in files)) throw new Error('missing'); return { isFile: true, size: files[p]!.length, mtimeMs: 0 } },
      read: async (p: string, start: number, len: number) => Buffer.from(files[p]!.slice(start, start + len)),
    } as unknown as MachineFs
    const jobs = await readClaudeJobs(fs, '/t.jsonl')
    expect(jobs.map(j => [j.id, j.lines])).toEqual([['b5', []], ['b4', []], ['a2', []], ['b1', ['compiling', 'done']]])
  })
})

const FOOTER = '────\n❯ \n────\n  ⏵⏵ auto mode on · 2 shells · ↓ to manage'
const LIST = (sel: number) => ['  Background', '  2 shells',
  `  ${sel === 0 ? '❯' : ' '} ● sleep 400                                            running`,
  `  ${sel === 1 ? '❯' : ' '} ● for i in $(seq 1 300); do echo tick $i; sleep 1; …   running`,
  '      Earlier in this session (0)', '  ↑/↓ to navigate · x to stop · Enter to view · Esc to close'].join('\n')
const DETAIL = '  sleep 400\n  shell\n  Status:   running\n  Command:  sleep 400\n  Output\n  No output yet\n  ← to go back · x to stop · Enter/Space to close · Esc to close'

function fakeClaude(screens: Record<string, string>, first = FOOTER) {
  const sent: string[] = []
  let screen = first
  let sel = 0
  return {
    sent,
    deps: {
      sleep: async () => {},
      read: async () => screen,
      keys: async (k: string[]) => {
        sent.push(...k)
        if (k[0] === 'down' && screen === FOOTER) screen = '────\n❯ \n────\n  ⏵⏵ auto mode on · 2 shells · enter to view tasks'
        else if (k[0] === 'enter') screen = screens.enter!
        else if (k[0] === 'down') screen = LIST(++sel)
        else if (k[0] === 'x') screen = screens.x!
        else if (k[0] === 'esc') screen = FOOTER
      },
    },
  }
}

describe('Stop through Claude Code\'s Background dialog', () => {
  it('reads the selected row or the details view, a long command cut by "…"', () => {
    expect(dialogSelection(LIST(1))).toEqual({ detail: false, text: 'for i in $(seq 1 300); do echo tick $i; sleep 1; …' })
    expect(dialogSelection(DETAIL)).toEqual({ detail: true, text: 'sleep 400' })
    expect(dialogSelection(FOOTER)).toBeNull()
    expect(namesJob('for i in $(seq 1 300); do echo tick $i; sleep 1; …', { command: 'for i in $(seq 1 300); do echo tick $i; sleep 1; done' })).toBe(true)
    expect(namesJob('sleep 400', { command: 'sleep 4000' })).toBe(false)
  })

  it('moves to the job\'s row, presses x, then closes the list', async () => {
    const c = fakeClaude({ enter: LIST(0), x: '  Background\n  1 shell\n  ❯   Earlier in this session (0)\n  ↑/↓ to navigate · Esc to close' })
    expect(await stopClaudeJob(c.deps, { command: 'for i in $(seq 1 300); do echo tick $i; sleep 1; done' }, 2)).toBe('stopped')
    expect(c.sent).toEqual(['down', 'enter', 'down', 'x', 'esc'])
  })

  it('one job: x from its details, which close themselves', async () => {
    const c = fakeClaude({ enter: DETAIL, x: FOOTER })
    expect(await stopClaudeJob(c.deps, { command: 'sleep 400' }, 1)).toBe('stopped')
    expect(c.sent).toEqual(['down', 'enter', 'x'])
  })

  it('never stops another job, and touches nothing while Claude is not at rest', async () => {
    const c = fakeClaude({ enter: DETAIL })
    expect(await stopClaudeJob(c.deps, { command: 'npm run dev' }, 1)).toBe('not_found')
    expect(c.sent).toEqual(['down', 'enter', 'esc'])
    const busy = fakeClaude({}, '✻ Orbiting… (3s)\n────\n❯ \n────\n  ⏵⏵ auto mode on')
    expect(await stopClaudeJob(busy.deps, { command: 'sleep 400' }, 1)).toBe('busy')
    expect(busy.sent).toEqual([])
  })
})
