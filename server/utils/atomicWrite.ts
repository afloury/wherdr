// A whole file written at once and durably: into a temporary file next to it,
// flushed to disk, renamed over it, then the folder flushed so the rename
// itself survives a power cut. A write cut halfway (a crash, a full disk, a
// power loss) leaves the old file as it was, never half of the new one nor an
// empty file. The folder is created when missing. Every data store goes
// through these (WHR-797); notes (notesStore.ts) use the same pieces.
//
// Node's fsync is libuv's, which on macOS asks for F_FULLFSYNC (the drive's
// own cache flushed too) and falls back to a plain fsync where it is refused.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export interface AtomicOptions { mode?: number, dirMode?: number }

// Flushes a folder's entries (a rename into it). Windows refuses to fsync a
// folder (EPERM) and NTFS keeps a rename without it: skipped there.
type DirFs = Pick<typeof fs, 'openSync' | 'fsyncSync' | 'closeSync'>
export function syncDir(dir: string, platform: NodeJS.Platform = process.platform, fsx: DirFs = fs) {
  if (platform === 'win32') return
  const fd = fsx.openSync(dir, 'r')
  try { fsx.fsyncSync(fd) } finally { fsx.closeSync(fd) }
}

export async function syncDirAsync(dir: string) {
  if (process.platform === 'win32') return
  const handle = await fs.promises.open(dir, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

// A new file written and flushed to disk (not yet renamed anywhere).
export async function writeSynced(file: string, data: string | Buffer, mode = 0o600) {
  const handle = await fs.promises.open(file, 'w', mode)
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally { await handle.close() }
}

export async function writeFileAtomic(file: string, data: string | Buffer, { mode = 0o600, dirMode }: AtomicOptions = {}) {
  const dir = path.dirname(file)
  await fs.promises.mkdir(dir, { recursive: true, ...(dirMode ? { mode: dirMode } : {}) })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await writeSynced(temp, data, mode)
    await fs.promises.rename(temp, file)
  } catch (error) {
    await fs.promises.rm(temp, { force: true }).catch(() => {})
    throw error
  }
  await syncDirAsync(dir)
}

export function writeFileAtomicSync(file: string, data: string | Buffer, { mode = 0o600, dirMode }: AtomicOptions = {}) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true, ...(dirMode ? { mode: dirMode } : {}) })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    const fd = fs.openSync(temp, 'w', mode)
    try {
      fs.writeFileSync(fd, data)
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    fs.renameSync(temp, file)
  } catch (error) {
    fs.rmSync(temp, { force: true })
    throw error
  }
  syncDir(dir)
}

// As JSON, two-space indented, ending with a newline.
export const writeJsonAtomic = (file: string, data: unknown, opts?: AtomicOptions) => writeFileAtomic(file, JSON.stringify(data, null, 2) + '\n', opts)
export const writeJsonAtomicSync = (file: string, data: unknown, opts?: AtomicOptions) => writeFileAtomicSync(file, JSON.stringify(data, null, 2) + '\n', opts)

// A JSON file about to be changed and written back: undefined only when it does
// not exist. Any other failure (EMFILE, EIO, EACCES, invalid JSON) throws, so a
// read-modify-write never starts from empty and drops what the file held.
export async function readJsonOrMissing(file: string): Promise<unknown> {
  let text: string
  try { text = await fs.promises.readFile(file, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return JSON.parse(text)
}
