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
    render('Costs $50 and $100 today, or $0.15/1M and $0.60/1M. Env: $HOME and $PATH.')
    expect(container.querySelectorAll('.katex')).toHaveLength(0)
    expect(container.textContent).toContain('$50 and $100')
    expect(container.textContent).toContain('$HOME and $PATH')
  })

  it('blocks unsafe links inside formulas (trust: false)', () => {
    render('$\\href{javascript:alert(1)}{click}$')
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull()
  })
})
