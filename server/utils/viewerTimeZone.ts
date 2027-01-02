import fs from 'node:fs'
import path from 'node:path'
import { validTimeZone } from '../../shared/resetTime'
import { writeFileAtomic } from './atomicWrite'
import { DATA_DIR } from './env'

const defaultFile = path.join(DATA_DIR, 'viewer-tz.txt')
let loaded = false
let current: string | undefined
let saved = Promise.resolve()

// Background work uses the last zone reported by the viewer's device.
export function viewerTimeZone(file?: string): string | undefined {
  if (file === undefined && loaded) return current
  let zone: string | undefined
  try { zone = validTimeZone(fs.readFileSync(file ?? defaultFile, 'utf8')) }
  catch { /* No saved zone yet. */ }
  if (file === undefined) {
    current = zone
    loaded = true
  }
  return zone
}

export function noteViewerTimeZone(raw: unknown, file?: string): string | undefined {
  if (file === undefined && loaded && raw === current) return current
  const zone = validTimeZone(raw)
  if (!zone) return loaded ? current : viewerTimeZone(file)
  if (file === undefined && zone === viewerTimeZone()) return zone
  current = zone
  loaded = true
  // Serialize renames so a slower, earlier request can't overwrite a more recent zone.
  saved = saved.then(async () => { await writeFileAtomic(file ?? defaultFile, `${zone}\n`) })
    .catch(() => { /* Keep using the in-memory zone if the data directory isn't writable. */ })
  return zone
}

export function resetViewerTimeZoneForTests(tz?: string): void {
  current = validTimeZone(tz)
  loaded = true
}
