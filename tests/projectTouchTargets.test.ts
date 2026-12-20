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

// Settings' mouse-sized controls keep their desktop size by touch and get an
// invisible hit area of at least 44 × 44 px instead (main.css, `.hit-44`).
it('main.css: Settings controls reach 44 × 44 px by a hit area, not a bigger box', () => {
  const css = readFileSync(join(__dirname, '../app/assets/css/main.css'), 'utf8')
  const block = css.slice(css.indexOf('/* .hit-44:'))
  const rule = /@media \(pointer: coarse\) \{([\s\S]*?)\n\}/.exec(block)?.[1] || ''
  for (const s of ['.hit-44', '.settings-top .icon-btn', '.machine-actions', '.add-machine', '.bar-pref-grip', '.key-order-step', '.settings-stepper button', '.settings-tabs > button', '.settings-action'])
    expect(rule).toContain(s)
  expect(rule).toMatch(/\)::before \{\s*content: ''; position: absolute; left: 50%; top: 50%; width: max\(100%, 44px\); height: max\(100%, 44px\);/)
  expect(rule).not.toMatch(/min-(height|width)|[^-]width: 44px|height: 44px/)
})
