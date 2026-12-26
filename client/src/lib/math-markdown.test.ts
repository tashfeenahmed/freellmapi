import { describe, expect, it } from 'vitest'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { remarkMathDelimiters } from './math-markdown'

interface TestNode {
  type: string
  value?: string
  url?: string
  children?: TestNode[]
}

function parseWithMath(md: string): TestNode {
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMath, { singleDollarTextMath: false })
    .use(remarkMathDelimiters)
  const tree = processor.parse(md) as unknown as TestNode
  return processor.runSync(tree as never, md) as unknown as TestNode
}

function findAll(node: TestNode, predicate: (n: TestNode) => boolean, acc: TestNode[] = []): TestNode[] {
  if (predicate(node)) acc.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) findAll(child, predicate, acc)
  }
  return acc
}

describe('remarkMathDelimiters', () => {
  it('converts inline \\(...\\), inline $...$, and display \\[...\\] / single-line $$...$$', () => {
    const tree = parseWithMath([
      'Inline \\(x^2 + 1\\), \\(a_1 + a_2\\), and $y = 2x$.',
      '',
      '\\[\\frac{a}{b}\\]',
      '',
      '$$\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}$$',
    ].join('\n'))

    const inlines = findAll(tree, n => n.type === 'inlineMath').map(n => n.value)
    expect(inlines).toEqual(['x^2 + 1', 'a_1 + a_2', 'y = 2x'])

    const blocks = findAll(tree, n => n.type === 'math').map(n => n.value)
    expect(blocks).toEqual(['\\frac{a}{b}', '\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}'])
  })

  it('leaves link and image URLs with $ query parameters untouched', () => {
    const tree = parseWithMath('[query](https://example.test/items?$filter=x&$select=name) ![img](https://example.test/p?$a=1&$b=2)')
    expect(findAll(tree, n => n.type === 'inlineMath' || n.type === 'math')).toHaveLength(0)
    expect(findAll(tree, n => n.type === 'link')[0].url).toBe('https://example.test/items?$filter=x&$select=name')
    expect(findAll(tree, n => n.type === 'image')[0].url).toBe('https://example.test/p?$a=1&$b=2')
  })

  it('keeps currency and shell variables literal even when mixed with real formulas', () => {
    const tree = parseWithMath('Costs $50 and $100; use $x$. Env: $HOME/$USER and $HOME and $PATH.')
    const inlines = findAll(tree, n => n.type === 'inlineMath').map(n => n.value)
    expect(inlines).toEqual(['x'])
    const text = findAll(tree, n => n.type === 'text').map(n => n.value).join('')
    expect(text).toContain('$50 and $100')
    expect(text).toContain('$HOME/$USER')
    expect(text).toContain('$HOME and $PATH')
  })

  it('preserves blockquote and list nesting for display math', () => {
    const quoteTree = parseWithMath('> \\[x^2\\]')
    const blockquote = findAll(quoteTree, n => n.type === 'blockquote')[0]
    expect(findAll(blockquote, n => n.type === 'math').map(n => n.value)).toEqual(['x^2'])

    const quoteMultiTree = parseWithMath('> \\[\n> a + b\n> = c\n> \\]')
    const blockquoteMulti = findAll(quoteMultiTree, n => n.type === 'blockquote')[0]
    expect(findAll(blockquoteMulti, n => n.type === 'math').map(n => n.value)).toEqual(['a + b\n= c'])

    const listTree = parseWithMath('- \\[y^2\\]')
    const listItem = findAll(listTree, n => n.type === 'listItem')[0]
    expect(findAll(listItem, n => n.type === 'math').map(n => n.value)).toEqual(['y^2'])

    const singleDollarBlockInQuote = parseWithMath('> $$z^2$$')
    const blockquoteSingle = findAll(singleDollarBlockInQuote, n => n.type === 'blockquote')[0]
    expect(findAll(blockquoteSingle, n => n.type === 'math').map(n => n.value)).toEqual(['z^2'])
  })

  it('leaves fenced, indented, container-nested code blocks, and inline code untouched', () => {
    const src = [
      '    \\[indented\\]',
      '',
      '> ~~~tex',
      '> \\[nested\\]',
      '> ~~~',
      '',
      'Use `\\(a + b\\)` and ``\\[`x`\\]``.',
    ].join('\n')
    const tree = parseWithMath(src)
    expect(findAll(tree, n => n.type === 'inlineMath' || n.type === 'math')).toHaveLength(0)
    const codes = findAll(tree, n => n.type === 'code').map(n => n.value)
    expect(codes).toEqual(['\\[indented\\]', '\\[nested\\]'])
  })

  it('leaves escaped delimiters, multi-line $$ blocks, and unclosed streaming delimiters intact', () => {
    const escaped = parseWithMath('Literal \\\\(x\\\\) and \\\\[y\\\\].')
    expect(findAll(escaped, n => n.type === 'inlineMath' || n.type === 'math')).toHaveLength(0)

    const multi = parseWithMath('$$\n\\text{literal } \\(a\\) \\text{ and } $x$\n$$')
    expect(findAll(multi, n => n.type === 'math').map(n => n.value)).toEqual(['\\text{literal } \\(a\\) \\text{ and } $x$'])

    const streaming = parseWithMath('Streaming \\(\\frac{a}{b} and \\[\\begin{matrix} 1 & 2')
    expect(findAll(streaming, n => n.type === 'inlineMath' || n.type === 'math')).toHaveLength(0)

    const unclosedBeforeCode = parseWithMath('Unclosed \\[ then `\\]` in code.')
    expect(findAll(unclosedBeforeCode, n => n.type === 'inlineMath' || n.type === 'math')).toHaveLength(0)
  })
})
