import { describe, expect, it } from 'vitest'
import { normalizeMathDelimiters } from './math-markdown'

describe('normalizeMathDelimiters', () => {
  it('converts inline \\( ... \\), inline $...$, and single/multi-line display \\[ ... \\] / $$ ... $$', () => {
    expect(normalizeMathDelimiters('Inline \\(x^2 + 1\\) and \\( a + b \\).'))
      .toBe('Inline $$x^2 + 1$$ and $$a + b$$.')

    expect(normalizeMathDelimiters('Formula $x^2 + 1$ and $\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}$.'))
      .toBe('Formula $$x^2 + 1$$ and $$\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}$$.')

    expect(normalizeMathDelimiters('Before \\[\\frac{a}{b}\\] after'))
      .toBe('Before \n$$\n\\frac{a}{b}\n$$\n after')

    const multi = 'Eq:\n\\[\n\\int_0^\\infty e^{-x^2} dx\n= \\frac{\\sqrt{\\pi}}{2}\n\\]'
    expect(normalizeMathDelimiters(multi))
      .toBe('Eq:\n$$\n\\int_0^\\infty e^{-x^2} dx\n= \\frac{\\sqrt{\\pi}}{2}\n$$')

    expect(normalizeMathDelimiters('$$\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}$$'))
      .toBe('$$\n\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}\n$$')
  })

  it('does not treat currency values or shell variables as math', () => {
    expect(normalizeMathDelimiters('Costs $50 and $100 today.')).toBe('Costs $50 and $100 today.')
    expect(normalizeMathDelimiters('$0.15/1M input and $0.60/1M output')).toBe('$0.15/1M input and $0.60/1M output')
    expect(normalizeMathDelimiters('Price range $5-$10.')).toBe('Price range $5-$10.')
    expect(normalizeMathDelimiters('Use $HOME and $PATH in bash.')).toBe('Use $HOME and $PATH in bash.')
  })

  it('leaves fenced code blocks (backticks and tildes) untouched', () => {
    const src = [
      '```tex',
      '\\(a + b\\)',
      '\\[c + d\\]',
      '$e + f$',
      '```',
      '',
      '~~~latex',
      '\\(g + h\\)',
      '~~~',
    ].join('\n')
    expect(normalizeMathDelimiters(src)).toBe(src)
  })

  it('leaves multi-line $$ ... $$ blocks untouched without re-normalizing inner content', () => {
    const src = [
      '$$',
      '\\text{literal } \\(a\\) \\text{ and } $x$',
      'a^2 + b^2 = c^2',
      '$$',
    ].join('\n')
    expect(normalizeMathDelimiters(src)).toBe(src)
  })

  it('leaves inline code spans untouched and ignores closing delimiters inside code spans', () => {
    const src = 'Use `\\(a + b\\)` and ``\\[`x`\\]`` in docs.'
    expect(normalizeMathDelimiters(src)).toBe(src)
    const unclosedBeforeCode = 'Unclosed \\[ then `\\]` in code.'
    expect(normalizeMathDelimiters(unclosedBeforeCode)).toBe(unclosedBeforeCode)
    const unclosedInlineBeforeCode = 'Unclosed \\( then `\\)` in code.'
    expect(normalizeMathDelimiters(unclosedInlineBeforeCode)).toBe(unclosedInlineBeforeCode)
  })

  it('leaves escaped delimiters and unclosed streaming delimiters untouched', () => {
    expect(normalizeMathDelimiters('Literal \\\\(x\\\\) and \\\\[y\\\\].'))
      .toBe('Literal \\\\(x\\\\) and \\\\[y\\\\].')
    expect(normalizeMathDelimiters('Streaming \\(\\frac{a}{b}'))
      .toBe('Streaming \\(\\frac{a}{b}')
    expect(normalizeMathDelimiters('Streaming \\[\\begin{matrix} 1 & 2'))
      .toBe('Streaming \\[\\begin{matrix} 1 & 2')
  })
})
