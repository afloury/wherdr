// Photos and files for an agent on herdr-core: terminal.put writes them beside
// the terminal, on its own machine (local or remote), and returns the path to
// put in the draft. Never retried: a timeout does not prove nothing was written.
// A core that lists terminal.put_begin (0.1.22+) takes the file in pieces on a
// framed connection, so a big file never holds a remote machine's link for
// every other terminal on it; an older core gets one terminal.put.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { HerdrError } from './herdr'
import { failure, type CoreInputDeps } from './coreInput'
import { REFUSED } from './attachments'
import { UPLOAD_DIR, log } from './env'
import { coreCapabilities } from '../../shared/coreCapabilities'
import { safeUploadExtension } from '../../shared/uploadName'
import { SNIFF_BYTES, attachmentRef, checkAttachment, isStoredAttachmentName, storedAttachmentName } from '../../shared/attachments'

// core's limit for one terminal.put (raw bytes).
export const CORE_PUT_MAX = 8 * 1024 * 1024
const TOO_LARGE = 'File too large for herdr-core (8 MB max)'
// Pieces (raw bytes): core takes at most 1 MB in one. Each grows while it crosses
// the link quickly and shrinks when slow, so typing never waits long behind one.
export const PIECE = { first: 64 * 1024, min: 16 * 1024, max: 1024 * 1024, fastMs: 350, slowMs: 1000 }
const nextPiece = (size: number, ms: number) =>
  ms < PIECE.fastMs ? Math.min(size * 2, PIECE.max) : ms > PIECE.slowMs ? Math.max(size / 2, PIECE.min) : size

// The file in pieces, or null when this core has none (older than 0.1.22). On any
// failure the transfer is aborted, so core keeps no half-written part file.
async function putInPieces(deps: CoreInputDeps, terminal: string, name: string, data: Buffer): Promise<{ path: string } | null> {
  if (!deps.framed) return null
  const c = await deps.framed()
  try {
    const discover = await c.call<Parameters<typeof coreCapabilities>[0]>('rpc.discover', {}, 8000).catch(() => null)
    if (!coreCapabilities(discover).chunkedPut) return null
    const transfer = crypto.randomBytes(16).toString('hex')
    try {
      await c.call('terminal.put_begin', { terminal, name, bytes: data.length, transfer }, 15000)
      for (let offset = 0, size = PIECE.first; offset < data.length;) {
        const piece = data.subarray(offset, offset + size)
        const started = Date.now()
        await c.call('terminal.put_chunk', { transfer, offset, data: piece.toString('base64') }, 30000)
        offset += piece.length
        size = nextPiece(size, Date.now() - started)
      }
      return await c.call<{ path: string }>('terminal.put_finish', { transfer }, 30000)
    } catch (e) {
      await c.call('terminal.put_abort', { transfer }, 3000).catch(() => {})
      throw e
    }
  } finally { c.close() }
}

export async function corePut(deps: CoreInputDeps, paneId: unknown, name: string, data: Buffer) {
  const p = typeof paneId === 'string' ? deps.pane(paneId) : undefined
  if (!p?.coreAddress) throw new HerdrError('bad_pane', 'Pane not found')
  if (!data.length) throw new HerdrError('empty', 'Empty file')
  if (data.length > CORE_PUT_MAX) throw new HerdrError('too_large', TOO_LARGE)
  try {
    const r = await putInPieces(deps, p.coreAddress, name, data)
      ?? await deps.call<{ path: string }>('terminal.put', { terminal: p.coreAddress, name, data: data.toString('base64') }, 60000)
    if (!r || typeof r.path !== 'string' || !r.path) throw new HerdrError('internal', 'herdr-core did not return a path')
    log(`file put ${name} (${Math.round(data.length / 1024)} KB) -> ${p.coreAddress}`)
    return r.path
  } catch (e) { failure(e) }
}

// Photo (shrunk by the browser): a local copy keeps its thumbnail after a reload.
export async function corePutPhoto(deps: CoreInputDeps, paneId: unknown, data: Buffer, ext: string) {
  const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}.${ext}`
  const remote = await corePut(deps, paneId, name, data)
  try {
    await fs.promises.mkdir(UPLOAD_DIR, { recursive: true })
    await fs.promises.writeFile(path.join(UPLOAD_DIR, name), data, { mode: 0o600 })
  } catch { /* thumbnail only */ }
  return { path: remote, name }
}

// Same checks as v2 (kinds the agent reads), another transport.
export async function corePutAttachment(deps: CoreInputDeps, paneId: unknown, originalName: string, data: Buffer) {
  const p = typeof paneId === 'string' ? deps.pane(paneId) : undefined
  if (!p?.coreAddress) throw new HerdrError('bad_pane', 'Pane not found')
  if (data.length > CORE_PUT_MAX) throw new HerdrError('too_large', TOO_LARGE)
  const check = checkAttachment(p.agent, { name: originalName, type: '', size: data.length }, data.subarray(0, SNIFF_BYTES))
  if (check.ok && check.kind === 'image') throw new HerdrError('unsupported', 'Images go through the photo upload')
  if (!check.ok) throw new HerdrError(check.reason === 'too_large' ? 'too_large' : 'unsupported', REFUSED[check.reason])
  const stored = storedAttachmentName(originalName, new Date(), crypto.randomBytes(3).toString('hex'))
  if (!isStoredAttachmentName(stored)) throw new HerdrError('bad_name', 'Invalid file name')
  const remote = await corePut(deps, paneId, stored, data)
  return { path: remote, name: stored, kind: check.kind, size: data.length, ref: attachmentRef(p.agent, check.kind, remote) }
}

// Terminal paste/drop of any file: name generated here, extension kept if safe.
export async function corePutFile(deps: CoreInputDeps, paneId: unknown, ext: string, data: Buffer) {
  const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}.${safeUploadExtension(ext)}`
  return { path: await corePut(deps, paneId, name, data), name }
}
