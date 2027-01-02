import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { noteViewerTimeZone, resetViewerTimeZoneForTests, viewerTimeZone } from '../server/utils/viewerTimeZone'

let dir: string, file: string
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'viewer-zone-'))
  file = path.join(dir, 'viewer-tz.txt')
})
afterEach(async () => {
  resetViewerTimeZoneForTests()
  await fs.rm(dir, { recursive: true, force: true })
})

it('has no viewer zone before a device reports one', () => {
  expect(viewerTimeZone(file)).toBeUndefined()
})

it('persists the most recent device zone across reloads', async () => {
  for (const zone of ['Europe/Paris', 'America/New_York']) {
    noteViewerTimeZone(zone, file)
    expect(viewerTimeZone()).toBe(zone)
    await vi.waitFor(async () => expect(await fs.readFile(file, 'utf8')).toBe(`${zone}\n`))
    resetViewerTimeZoneForTests()
    expect(viewerTimeZone(file)).toBe(zone)
  }
})

it('ignores an invalid header without replacing the cached or saved zone', async () => {
  noteViewerTimeZone('Europe/Paris', file)
  await vi.waitFor(() => expect(viewerTimeZone(file)).toBe('Europe/Paris'))
  expect(noteViewerTimeZone('Invalid/Zone', file)).toBe('Europe/Paris')
  expect(viewerTimeZone()).toBe('Europe/Paris')
  expect(viewerTimeZone(file)).toBe('Europe/Paris')
})
