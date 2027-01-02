// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import { md } from '../app/utils/markdown'

// happy-dom cannot run DOMPurify's tree traversal. Exercise our attribute
// hook on real elements; browser tests cover the sanitizer itself.
vi.mock('dompurify', () => {
  let attributes: (node: Element) => void
  return { default: {
    addHook(name: string, fn: typeof attributes) {
      if (name === 'afterSanitizeAttributes') attributes = fn
    },
    sanitize(input: string | DocumentFragment) {
      const template = document.createElement('template')
      if (typeof input === 'string') template.innerHTML = input
      else template.content.append(input)
      template.content.querySelectorAll('*').forEach(attributes)
      return template.innerHTML
    },
  } }
})

function message(text: string) {
  const template = document.createElement('template')
  template.innerHTML = md(text, { message: true })
  return template.content
}

it('keeps the dimensions and alt of a message image without a browser URL', () => {
  const fragment = message('<img src="../../shots/side by side.png" width="390" height="200" alt="Before &amp; after">')
  const image = fragment.querySelector('img')!
  expect(image.getAttribute('src')).toBeNull()
  expect(image.getAttribute('data-message-src')).toBe('../../shots/side by side.png')
  expect(image.getAttribute('alt')).toBe('Before & after')
  expect(image.getAttribute('width')).toBe('390')
  expect(image.getAttribute('height')).toBe('200')
})

it('decodes Markdown paths once and leaves resolution to the agent', () => {
  const fragment = message('![Plot](<~/My Files/a%23b%2520.png>) [Read](%2E%2E/notes%20%C3%A9.md) [Log](/tmp/log.txt)')
  const image = fragment.querySelector('img')!
  expect(image.hasAttribute('src')).toBe(false)
  expect(image.getAttribute('data-message-src')).toBe('~/My Files/a#b%20.png')
  expect(image.getAttribute('alt')).toBe('Plot')
  const links = fragment.querySelectorAll('a')
  expect(links[0]!.getAttribute('data-message-href')).toBe('../notes é.md')
  expect(links[1]!.getAttribute('data-message-href')).toBe('/tmp/log.txt')
  for (const link of links) {
    expect(link.hasAttribute('href')).toBe(false)
    expect(link.hasAttribute('target')).toBe(false)
    expect(link.getAttribute('role')).toBe('link')
    expect(link.tabIndex).toBe(0)
  }
})

it('strips local URL suffixes before decoding literal filename characters', () => {
  const fragment = message('![Plot](plot%23a%3Fb.png?v=2#preview) [Read](notes%3Fa%23b.md#summary)')
  expect(fragment.querySelector('img')!.getAttribute('data-message-src')).toBe('plot#a?b.png')
  expect(fragment.querySelector('a')!.getAttribute('data-message-href')).toBe('notes?a#b.md')
})

it('ignores forged file markers and removes local alternate image URLs', () => {
  const fragment = message('<picture><source srcset="other.png 2x"><img src="pic.png" srcset="large.png 2x" data-message-src="wrong"></picture> <a href="file name.txt" data-message-href="wrong">Read</a> <span data-message-src="wrong">Text</span>')
  expect(fragment.querySelector('[srcset], [src], [href], span[data-message-src]')).toBeNull()
  expect(fragment.querySelector('img')!.getAttribute('data-message-src')).toBe('pic.png')
  expect(fragment.querySelector('a')!.getAttribute('data-message-href')).toBe('file name.txt')
})

it('keeps web, data and in-app destinations out of the file handler', () => {
  const fragment = message('[Board](#/board) [Site](https://example.org/page) <img src="//example.org/p.png" data-message-src="wrong"> <img src="data:image/png;base64,AAAA"> <a href="https://example.org" data-message-href="wrong">Web</a>')
  expect(fragment.querySelector('[data-message-src], [data-message-href]')).toBeNull()
  expect(fragment.querySelector('a.md-app-link')!.getAttribute('href')).toBe('#/board')
  expect(fragment.querySelector('a[href="https://example.org/page"]')!.getAttribute('target')).toBe('_blank')
  expect(fragment.querySelector('img[src="//example.org/p.png"]')).not.toBeNull()
  expect(fragment.querySelector('img[src="data:image/png;base64,AAAA"]')).not.toBeNull()
})

it('keeps the same text separate in message, document and plain caches', () => {
  const text = '![Logo](logo.png) [About](about.md)'
  expect(md(text, { message: true })).toContain('data-message-src="logo.png"')
  expect(md(text, { doc: true })).toContain('data-src="logo.png"')
  expect(md(text, { plain: true })).toContain('href="about.md"')
  expect(md(text)).not.toContain('data-message-')
})
