import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { readDocs } from '../server/utils/wherdrDocs'
import { reviewFile } from '../shared/pm/advance'
import { alfredFiles } from '../shared/pm/alfred'
import { mainRoleFiles, roleFiles } from '../shared/pm/coordinator'
import { company } from '../shared/pm/examples'
import { instructionsText } from '../shared/pm/run'
import { HOME_GUIDE } from '../shared/pm/uiGuide'

const project = { key: 'ABC', name: 'Example', machine: '', path: '/src/example', addedAt: 1 }
const task = { id: 'ABC-1', project: project.key, title: 'Fix layout', description: '', type: Object.keys(company.taskTypes)[0]!, state: 'todo' as const, createdAt: 0 }
const run = { worktree: '/work', branch: 'task/ABC-1' }
const alfred = (pm: boolean) => alfredFiles({ home: '/data/alfred', version: '3.0.0', docs: '/opt/wherdr/docs', pm, projects: [], address: { local: 'http://127.0.0.1' } }, mainRoleFiles([])['AGENTS.md']!.split('\n'))['AGENTS.md']!

it('gives each role the same Home instructions published in the running docs', () => {
  const guide = HOME_GUIDE.join('\n')
  expect(readDocs(resolve(__dirname, '../docs'), 'home.md#home-status').text).toContain(guide)
  expect(guide).toContain('`wherdr pm show --status`')
  expect(guide).toContain('`wherdr pm show <task> --status`')
  expect(guide).toContain('`wherdr pm docs`')
  for (const text of [
    instructionsText(project, company, task, run),
    reviewFile(task, run, 'Review it.', '/verdict.json'),
    roleFiles(project, company, [])['AGENTS.md']!,
    alfred(true),
  ]) {
    expect(text.split(guide)).toHaveLength(2)
    expect(text).not.toContain('/llms.txt')
  }
})

it('keeps the installed index for Alfred when projects are off', () => {
  const text = alfred(false)
  expect(text).toContain('/opt/wherdr/docs/llms.txt')
  expect(text).not.toContain('wherdr pm show --status')
})
