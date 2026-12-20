import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

// docs/design.md: every touch target is at least 44 × 44 px. The group sheet's
// Create and the Webhooks tab's Create, Copy, Done and Revoke are Nuxt UI
// buttons sized for a mouse; by touch their own rule lifts them to 44 px.
const coarse = (file: string) => {
  const src = readFileSync(join(__dirname, '../app/components', file), 'utf8')
  return /@media \(pointer: coarse\) \{([^\n]*)\}\n/.exec(src)?.[1] || ''
}

it.each([
  ['ProjectGroupSheet.vue', ['.pgroup-new > button']],
  ['ProjectHooks.vue', ['.ph-new > button', '.ph-token-actions > button', '.ph-row > button']],
])('%s: its buttons reach 44 × 44 px by touch', (file, selectors) => {
  const rule = coarse(file)
  for (const s of selectors) expect(rule).toContain(s)
  expect(rule).toMatch(/min-height: 44px; min-width: 44px;/)
})
