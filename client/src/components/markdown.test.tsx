// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Markdown } from './markdown'

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
})

function render(md: string) {
  act(() => root.render(<Markdown>{md}</Markdown>))
}

describe('Markdown math rendering (#2256)', () => {
  it('renders inline $...$ and \\(...\\) with KaTeX HTML + accessible MathML + TeX annotation', () => {
    render('Formula $x^2 + 1$ and \\(\\frac{a}{b}\\).')
    const katex = container.querySelectorAll('.katex')
    expect(katex).toHaveLength(2)

    const maths = container.querySelectorAll('math')
    expect(maths).toHaveLength(2)

    const annotations = Array.from(
      container.querySelectorAll('annotation[encoding="application/x-tex"]'),
    ).map(el => el.textContent)
    expect(annotations).toEqual(['x^2 + 1', '\\frac{a}{b}'])
  })

  it('renders display math blocks ($$...$$, \\[...\\], align) with block MathML', () => {
    render([
      '$$\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}$$',
      '',
      '\\[\\begin{aligned} a &= b + c \\\\ d &= e \\end{aligned}\\]',
    ].join('\n'))

    const displays = container.querySelectorAll('.katex-display')
    expect(displays).toHaveLength(2)

    const blockMaths = container.querySelectorAll('math[display="block"]')
    expect(blockMaths).toHaveLength(2)
  })

  it('does not render math inside inline code or fenced code blocks', () => {
    render('Inline `$a + b$` and `\\(x\\)`\n\n```tex\n\\[y = z\\]\n$w$\n```')
    expect(container.querySelectorAll('.katex')).toHaveLength(0)
    expect(container.querySelectorAll('code').length).toBeGreaterThanOrEqual(3)
  })

  it('handles malformed or mid-stream incomplete LaTeX without throwing', () => {
    expect(() => render('$\\frac{a$ and $$\\begin{matrix} 1 &$$')).not.toThrow()
    expect(container.textContent).toBeTruthy()
  })

  it('does not corrupt currency prose or shell variables into math', () => {
    render('Costs $50 and $100 today, or $0.15/1M and $0.60/1M. Env: $HOME/$USER and $HOME and $PATH.')
    expect(container.querySelectorAll('.katex')).toHaveLength(0)
    expect(container.textContent).toContain('$50 and $100')
    expect(container.textContent).toContain('$HOME/$USER')
    expect(container.textContent).toContain('$HOME and $PATH')
  })

  it('keeps currency literal while rendering adjacent inline math', () => {
    render('Costs $50 and $100; use $x$.')
    expect(container.querySelectorAll('.katex')).toHaveLength(1)
    expect(container.textContent).toContain('$50 and $100')
    expect(container.querySelector('annotation[encoding="application/x-tex"]')?.textContent).toBe('x')
  })

  it('leaves link URLs with $ query parameters untouched', () => {
    render('[query](https://example.test/items?$filter=x&$select=name)')
    expect(container.querySelectorAll('.katex')).toHaveLength(0)
    const link = container.querySelector('a')
    expect(link?.getAttribute('href')).toBe('https://example.test/items?$filter=x&$select=name')
  })

  it('preserves blockquote nesting and skips indented and blockquoted code blocks', () => {
    render('> \\[x^2\\]\n\n    \\[y^2\\]\n\n> ~~~tex\n> \\[z^2\\]\n> ~~~')
    const quoteMath = container.querySelector('blockquote .katex-display')
    expect(quoteMath).not.toBeNull()
    expect(container.querySelectorAll('.katex')).toHaveLength(1)
    expect(container.querySelectorAll('code').length).toBeGreaterThanOrEqual(2)
  })

  it('blocks unsafe links inside formulas (trust: false)', () => {
    render('$\\href{javascript:alert(1)}{click}$')
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull()
  })
})
