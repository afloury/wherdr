import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { reportSubagents } from './fixtures/launchLine'
import { withSubagentReporter } from '../server/utils/subagentLaunch'
import { agentLine } from '../shared/pm/run'
import { ID, idArg } from '../shared/pm/programResume'

const cli = `#!/bin/sh
case "$1" in
  --extension=*) test -s "\${1#--extension=}" && printf 'extension\\000' ;;
  --plugin-dir=*) test -s "\${1#--plugin-dir=}/hooks/register.js" && printf 'plugin\\000' ;;
esac
printf '%s\\000' "$@"
`
const prompt = 'Read $(touch injected); echo "$HOME" *'
const args = ['--profile', 'account two', '', prompt]

function launch(program: string, blocked = false) {
  const home = mkdtempSync(join(tmpdir(), "agent's home "))
  try {
    writeFileSync(join(home, 'agent-sub'), cli, { mode: 0o700 })
    if (blocked) writeFileSync(join(home, '.cache'), 'not a directory')
    const exe = program === 'claude' ? "'agent-sub'" : 'agent-sub'
    const start = `${withSubagentReporter(program, exe)} '--profile' 'account two' '' '${prompt}'`
    const output = execFileSync('/bin/sh', ['-c', start], {
      cwd: home, encoding: 'utf8', env: { HOME: home, PATH: `${home}:${dirname(process.execPath)}:/usr/bin:/bin` },
    })
    expect(existsSync(join(home, 'injected'))).toBe(false)
    return { home, output: output.split('\0').slice(0, -1) }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

it.each(['omp', 'claude'])('leaves plain and named %s launches untouched with reporting off', (program) => {
  reportSubagents(false)
  expect(withSubagentReporter(program, program)).toBe(`exec ${program}`)
  const agent = { program, command: `account --profile two ${program}` }
  const line = agentLine(agent, 'model', '/instructions', undefined, undefined, ['/ctx'], [], withSubagentReporter)
  expect(line).toBe(`exec account '--profile' 'two' '${program}' '--add-dir' '/ctx' '--model' 'model' 'Read /instructions and follow it.'`)
})

describe('subagent reporter launch', () => {
  beforeEach(() => { reportSubagents() })
  it.each(['omp', 'claude'])('keeps the full named %s command before the reporter on start and resume', (program) => {
    const home = mkdtempSync(join(tmpdir(), "agent's home "))
    try {
      writeFileSync(join(home, program), cli, { mode: 0o700 })
      writeFileSync(join(home, 'account'), `#!/bin/sh
[ "$1" = --profile ] && [ "$2" = two ] || exit 2
shift 2
exec "$@"
`, { mode: 0o700 })
      const id = program === 'omp' ? '/sessions/a b.jsonl' : 'session-1'
      const reporter = program === 'omp' ? ['extension', expect.stringContaining(`--extension=${home}/`)] : ['plugin', expect.stringContaining(`--plugin-dir=${home}/`)]
      for (const command of [`env LANG=C ${program}`, `account --profile two ${program}`]) {
        for (const resume of [false, true]) {
          const session = resume ? { id: program === 'omp' ? id : ID, resume: prompt } : undefined
          const line = agentLine({ program, command }, 'model', '/instructions', session, undefined, ['/ctx'], [], withSubagentReporter)
          const output = execFileSync('/bin/sh', ['-c', resume && program === 'claude' ? idArg(line) : line, 'sh', id], {
            cwd: home, encoding: 'utf8', env: { HOME: home, PATH: `${home}:/usr/bin:/bin` },
          })
          const tail = !resume ? ['Read /instructions and follow it.'] : program === 'omp' ? [`--resume=${id}`, prompt] : ['--resume', id, prompt]
          expect(output.split('\0').slice(0, -1)).toEqual([...reporter, '--add-dir', '/ctx', '--model', 'model', ...tail])
          expect(existsSync(join(home, 'injected'))).toBe(false)
        }
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('passes an existing omp extension to a named agent without expanding its arguments', () => {
    const { home, output } = launch('omp')
    expect(output).toEqual(['extension', expect.stringMatching(/^--extension=\/.*\/reporter\.mjs$/), ...args])
    expect(output[1]).toContain(`--extension=${home}/`)
  })

  it('passes a Claude plugin with its registration hook already in place', () => {
    const { home, output } = launch('claude')
    expect(output).toEqual(['plugin', expect.stringContaining(`--plugin-dir=${home}/`), ...args])
  })

  it.each(['omp', 'claude'])('still starts %s without reporter arguments when the cache is blocked', (program) => {
    expect(launch(program, true).output).toEqual(args)
  })

  it('leaves other harnesses alone', () => {
    expect(launch('codex').output).toEqual(args)
  })
})
