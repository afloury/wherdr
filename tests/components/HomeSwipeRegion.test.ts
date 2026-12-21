// A swipe slides only the region of the tabs row above where it starts: under
// the machine row, everything (.home-content); under the project row, only what
// is under it (.project-panes), the counters above it stay still.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { defineComponent, h, ref } from 'vue'
import { useHomeSwipe } from '~/composables/useHomeSwipe'

// Laid-out rows: the machine row ends at y 50, the project row at y 200.
const bottoms: Record<string, number> = { 'machine-bar': 50, 'project-bar': 200 }
const row = (testid: string) => h('div', { 'data-testid': testid }, [h('div', { class: 'machine-bar' })])

const Harness = defineComponent({
  setup() {
    const root = ref<HTMLElement | null>(null)
    const pick = { machine: ref('a'), project: ref('x') }
    useHomeSwipe(root, [
      { testid: 'machine-bar', region: '.home-content', ids: () => ['a', 'b'], current: () => pick.machine.value, commit: id => { pick.machine.value = id } },
      { testid: 'project-bar', region: '.project-panes', ids: () => ['x', 'y'], current: () => pick.project.value, commit: id => { pick.project.value = id } },
    ])
    return () => h('section', { ref: root, id: 'home' }, [
      row('machine-bar'),
      h('div', { class: 'home-content' }, [h('div', { class: 'scroll home-pane' }, [
        h('div', { class: 'stats' }),
        row('project-bar'),
        h('div', { class: 'project-panes' }, [h('div', { class: 'home-pane' })]),
      ])]),
    ])
  },
})

function touch(el: Element, type: string, x: number, y: number) {
  el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [{ clientX: x, clientY: y } as Touch] }))
}

afterEach(() => vi.restoreAllMocks())

describe('home swipe region', () => {
  it('slides what is under the row the swipe starts below, nothing above it', async () => {
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { bottom: bottoms[this.dataset.testid ?? ''] ?? 0 } as DOMRect
    })
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390)
    const w = await mountSuspended(Harness, { attachTo: document.body })
    const content = w.get('.home-content').element, projects = w.get('.project-panes').element
    const swipe = (y: number) => { touch(content, 'touchstart', 200, y); touch(content, 'touchmove', 120, y + 2) }

    swipe(300)
    expect(projects.classList.contains('home-dragging')).toBe(true)
    expect(content.classList.contains('home-dragging')).toBe(false)
    touch(content, 'touchend', 120, 302)
    expect(projects.classList.contains('home-dragging')).toBe(false)

    swipe(120)
    expect(content.classList.contains('home-dragging')).toBe(true)
    expect(projects.classList.contains('home-dragging')).toBe(false)
    touch(content, 'touchend', 120, 122)
    w.unmount()
  })
})
