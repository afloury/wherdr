import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createEvent, getQuery, type H3Event } from 'h3'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { HerdrError } from '../server/utils/herdr'
import { coreFilesMachine } from '../server/utils/coreFilesMachine'
import { fileDownload } from '../server/utils/fileDownload'
import { pmDir } from '../server/utils/pmHome'
import type { FilePreview } from '../shared/types'

const base = mkdtempSync(path.join(tmpdir(), 'message-files-'))
const home = path.join(base, 'home')
const cwd = path.join(home, 'work', 'branch')
const taskFolder = `${pmDir()}/tasks/WEB-3`
const pane = { id: 'p1', cwd: path.join(home, 'other'), machine: '' }
const remote = { id: 'p2', cwd: '/home/user/project', machine: 'remote' }
const findPane = (id: string) => [pane, remote].find(p => p.id === id)
const transcripts = { messageCwd: async (p: typeof pane, file: string) => file === 'old.jsonl' ? (p === remote ? p.cwd : cwd) : file === 'outside.jsonl' ? base : null }
const machine = async (key: string) => key === 'remote'
  ? {
      key,
      home: '/home/user',
      exec: async (_script: string, [root, rel]: string[]) => {
        const found = root === '/home/user' && (rel === 'project/report.txt' || rel === `${taskFolder}/report.txt`)
        return { code: found ? 0 : 4, stdout: Buffer.from(found ? '6\nremote' : ''), stderr: '' }
      },
    }
  : { key, home, exec: null }
vi.mock('../server/utils/pmStore', () => ({
  pmStore: () => ({
    projects: async () => [],
    task: async (id: string) => id === 'WEB-3' ? { id, project: 'WEB', machine: '' } : null,
  }),
}))
vi.mock('../server/utils/chatFiles', () => ({ chatFilesPolicy: async () => ({ level: 'home', protected: false }) }))
vi.mock('../server/utils/http', () => ({ defineApi: (fn: unknown) => fn }))
vi.mock('../server/utils/state', () => ({ findPane: (id: string) => findPane(id), transcripts: { messageCwd: (...args: Parameters<typeof transcripts.messageCwd>) => transcripts.messageCwd(...args) } }))
vi.mock('../server/utils/coreFilesMachine', () => ({ coreFilesMachine: (key: string) => machine(key) }))

function request(route: string, query: string) {
  const req = new IncomingMessage(new Socket())
  req.url = `/api/files/${route}?${query}`
  return createEvent(req, new ServerResponse(req))
}
let read: (event: H3Event) => Promise<FilePreview>
const preview = (path: string, file = 'old.jsonl', pane = 'p1') =>
  read(request('read', new URLSearchParams({ from: 'message', pane, file, path }).toString()))
beforeAll(async () => {
  mkdirSync(cwd, { recursive: true })
  mkdirSync(path.join(home, taskFolder), { recursive: true })
  writeFileSync(path.join(home, taskFolder, 'report.txt'), 'task host')
  writeFileSync(path.join(home, taskFolder, 'shot.png'), 'shot')
  writeFileSync(path.join(home, taskFolder, 'clip.mp4'), '0000ftypisom')
  symlinkSync(path.join(base, 'private.txt'), path.join(home, taskFolder, 'link.txt'))
  mkdirSync(pane.cwd)
  mkdirSync(path.join(home, 'shots'))
  writeFileSync(path.join(home, 'shots', 'image #1.png'), 'image')
  writeFileSync(path.join(cwd, 'report.txt'), 'recorded folder')
  writeFileSync(path.join(cwd, 'page.html'), '<p>hello</p>')
  writeFileSync(path.join(cwd, 'report.pdf'), '%PDF-1.7')
  writeFileSync(path.join(cwd, '100%20.txt'), 'literal percent')
  writeFileSync(path.join(home, 'report.txt'), 'not the agent folder')
  writeFileSync(path.join(base, 'private.txt'), 'outside')
  symlinkSync(path.join(base, 'private.txt'), path.join(cwd, 'link.txt'))
  vi.stubGlobal('defineApi', (fn: unknown) => fn)
  vi.stubGlobal('getQuery', getQuery)
  vi.stubGlobal('findPane', findPane)
  vi.stubGlobal('HerdrError', HerdrError)
  vi.stubGlobal('coreFilesMachine', coreFilesMachine)
  vi.stubGlobal('transcripts', transcripts)
  // Nitro evaluates defineApi when the route loads, after the globals above.
  read = (await import('../server/api/files/read.get')).default as unknown as typeof read
})
afterAll(() => {
  vi.unstubAllGlobals()
  rmSync(base, { recursive: true, force: true })
})

describe('message file previews', () => {
  it('uses the recorded folder, including parents still inside the policy', async () => {
    await expect(preview('report.txt')).resolves.toMatchObject({ kind: 'text', text: 'recorded folder' })
    await expect(preview('../../shots/image #1.png')).resolves.toMatchObject({ kind: 'image', path: path.join(home, 'shots/image #1.png') })
  })
  it('does not guess home or the current pane folder for unknown or disallowed roots', async () => {
    await expect(preview('report.txt', 'unknown.jsonl')).rejects.toMatchObject({ code: 'bad_cwd' })
    await expect(read(request('read', 'pane=p1&from=message&path=report.txt'))).rejects.toMatchObject({ code: 'bad_cwd' })
    await expect(preview('report.txt', 'outside.jsonl')).rejects.toMatchObject({ code: 'outside_home' })
    await expect(preview('missing.txt')).rejects.toMatchObject({ code: 'not_found' })
  })
  it('holds the folder limits for traversal, protected paths and symlinks', async () => {
    await expect(preview('../../../private.txt')).rejects.toMatchObject({ code: 'outside_home' })
    await expect(preview('~/.ssh/config')).rejects.toMatchObject({ code: 'protected' })
    await expect(preview('link.txt')).rejects.toMatchObject({ code: 'outside' })
  })
  it('checks encoded traversal after query decoding and preserves literal percent signs', async () => {
    await expect(read(request('read', 'from=message&pane=p1&file=old.jsonl&path=%2e%2e%2f..%2F..%2Fprivate.txt'))).rejects.toMatchObject({ code: 'outside_home' })
    await expect(preview('100%20.txt')).resolves.toMatchObject({ text: 'literal percent' })
  })
  it('opens absolute and home paths without a working folder', async () => {
    for (const name of ['~/report.txt', path.join(home, 'report.txt')]) {
      await expect(preview(name, 'unknown.jsonl')).resolves.toMatchObject({ kind: 'text', text: 'not the agent folder' })
    }
  })
  it('reads a remote pane on its own machine', async () => {
    await expect(preview('report.txt', 'old.jsonl', 'p2')).resolves.toMatchObject({ kind: 'text', text: 'remote' })
  })
  it('opens explicit task paths on the task host but keeps a relative path on the agent machine', async () => {
    const download = (path: string) => fileDownload(request('download', new URLSearchParams({ pane: 'p2', file: 'old.jsonl', from: 'message', path }).toString()))
    for (const root of ['~', '/home/user', home]) {
      const folder = `${root}/${taskFolder}`
      await expect(preview(`${folder}/report.txt`, 'old.jsonl', 'p2')).resolves.toMatchObject({ text: 'task host' })
      await expect(preview(`${folder}/shot.png`, 'old.jsonl', 'p2')).resolves.toMatchObject({ kind: 'image', dataUrl: 'data:image/png;base64,c2hvdA==' })
      expect(String(await download(`${folder}/report.txt`))).toBe('task host')
    }
    await expect(preview(`../${taskFolder}/report.txt`, 'old.jsonl', 'p2')).resolves.toMatchObject({ text: 'remote' })
    expect(String(await download(`../${taskFolder}/report.txt`))).toBe('remote')
    await expect(download(`~/${taskFolder}/link.txt`)).rejects.toMatchObject({ code: 'outside' })
  })
  it('opens inline video on the task host for a remote conversation', async () => {
    const event = request('download', `pane=p2&from=message&inline=1&path=~/${taskFolder}/clip.mp4`)
    event.node.req.method = 'HEAD'
    await fileDownload(event)
    expect(event.node.res.getHeader('content-type')).toBe('video/mp4')
    expect(Number(event.node.res.getHeader('content-length'))).toBe(12)
  })
  it('downloads message HTML as an attachment even when inline is requested', async () => {
    const event = request('download', 'pane=p1&file=old.jsonl&from=message&path=page.html&inline=1')
    const { res } = event.node
    const body = await fileDownload(event)
    expect(String(body)).toBe('<p>hello</p>')
    expect(res.getHeader('content-type')).toBe('application/octet-stream')
    expect(res.getHeader('content-disposition')).toMatch(/^attachment/)
  })
  it('allows an inline PDF from the same folder but not a download via an escaping symlink', async () => {
    const query = 'pane=p1&file=old.jsonl&from=message&inline=1&path='
    const event = request('download', query + 'report.pdf')
    expect(String(await fileDownload(event))).toBe('%PDF-1.7')
    expect(event.node.res.getHeader('content-type')).toBe('application/pdf')
    await expect(fileDownload(request('download', query + 'link.txt'))).rejects.toMatchObject({ code: 'outside' })
  })
})
