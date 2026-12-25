/**
 * Remark plugin that adds LaTeX `\( ... \)` and `\[ ... \]` support, upgrades
 * standalone single-line `$$...$$` paragraphs to display math, and parses
 * currency- and shell-variable-safe inline `$...$` expressions on the mdast.
 *
 * Operating on parsed Markdown nodes (instead of rewriting the raw string
 * before parsing) guarantees that link/image URLs, indented code blocks,
 * container-nested code fences, inline code spans, and blockquote/list nesting
 * remain untouched.
 */

interface MdastPosition {
  start?: { offset?: number }
  end?: { offset?: number }
}

interface MdastNode {
  type: string
  value?: string
  url?: string
  children?: MdastNode[]
  position?: MdastPosition
  data?: object
}

interface MathSpan {
  start: number
  end: number
  inner: string
  display: boolean
}

const PHRASING_TYPES = new Set(['text', 'emphasis', 'strong', 'delete', 'break'])
const CURRENCY_TOKEN_RE = /^\$\d+(?:[.,]\d+)?(?=$|[\s,;:.!?/)\]"'\-–—])/
const ENV_VAR_TOKEN_RE = /^\$[A-Z_][A-Z0-9_]{1,}(?=$|[\s/\\:,;.)\]"'}-])/
const COMMONMARK_ESCAPE_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g

function isEscaped(src: string, index: number): boolean {
  let backslashes = 0
  for (let i = index - 1; i >= 0 && src[i] === '\\'; i--) {
    backslashes++
  }
  return backslashes % 2 === 1
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9'
}

function stripBlockquotePrefix(text: string): string {
  return text
    .split('\n')
    .map((line, idx) => (idx === 0 ? line : line.replace(/^[ \t]*>[ \t]?/, '')))
    .join('\n')
    .trim()
}

function makeInlineMath(value: string): MdastNode {
  return {
    type: 'inlineMath',
    value,
    data: {
      hName: 'code',
      hProperties: { className: ['language-math', 'math-inline'] },
      hChildren: [{ type: 'text', value }],
    },
  }
}

function makeDisplayMath(value: string): MdastNode {
  return {
    type: 'math',
    value,
    data: {
      hName: 'pre',
      hChildren: [
        {
          type: 'element',
          tagName: 'code',
          properties: { className: ['language-math', 'math-display'] },
          children: [{ type: 'text', value }],
        },
      ],
    },
  }
}

function scanMathSpans(raw: string, baseOffset: number, inBlockquote: boolean): MathSpan[] {
  const spans: MathSpan[] = []
  let i = 0

  while (i < raw.length) {
    // Display math: \[ ... \] (single-line or multi-line).
    if (raw[i] === '\\' && raw[i + 1] === '[' && !isEscaped(raw, i)) {
      let close = -1
      for (let j = i + 2; j < raw.length - 1; j++) {
        if (raw[j] === '\\' && raw[j + 1] === ']' && !isEscaped(raw, j)) {
          close = j
          break
        }
      }
      if (close !== -1) {
        const rawInner = raw.slice(i + 2, close)
        const inner = inBlockquote ? stripBlockquotePrefix(rawInner) : rawInner.trim()
        if (inner.length > 0) {
          spans.push({ start: baseOffset + i, end: baseOffset + close + 2, inner, display: true })
          i = close + 2
          continue
        }
      }
      i += 2
      continue
    }

    // Inline math: \( ... \) (single-line only).
    if (raw[i] === '\\' && raw[i + 1] === '(' && !isEscaped(raw, i)) {
      let close = -1
      for (let j = i + 2; j < raw.length - 1; j++) {
        if (raw[j] === '\n') break
        if (raw[j] === '\\' && raw[j + 1] === ')' && !isEscaped(raw, j)) {
          close = j
          break
        }
      }
      if (close !== -1) {
        const inner = raw.slice(i + 2, close).trim()
        if (inner.length > 0) {
          spans.push({ start: baseOffset + i, end: baseOffset + close + 2, inner, display: false })
          i = close + 2
          continue
        }
      }
      i += 2
      continue
    }

    // Single-$ handling with currency/env-variable guards.
    if (raw[i] === '$' && raw[i + 1] !== '$' && !isEscaped(raw, i)) {
      const rest = raw.slice(i)
      const currency = CURRENCY_TOKEN_RE.exec(rest)
      if (currency) {
        i += currency[0].length
        continue
      }
      const envVar = ENV_VAR_TOKEN_RE.exec(rest)
      if (envVar) {
        i += envVar[0].length
        continue
      }

      const next = raw[i + 1]
      if (next !== undefined && !isWhitespace(next)) {
        let close = -1
        for (let j = i + 1; j < raw.length; j++) {
          if (raw[j] === '\n') break
          if (raw[j] === '$' && !isEscaped(raw, j)) {
            const innerRest = raw.slice(j)
            const innerCurrency = CURRENCY_TOKEN_RE.exec(innerRest)
            if (innerCurrency) {
              j += innerCurrency[0].length - 1
              continue
            }
            const innerEnv = ENV_VAR_TOKEN_RE.exec(innerRest)
            if (innerEnv) {
              j += innerEnv[0].length - 1
              continue
            }
            if (!isWhitespace(raw[j - 1]) && raw[j + 1] !== '$' && !isDigit(raw[j + 1])) {
              close = j
              break
            }
          }
        }
        if (close !== -1) {
          const inner = raw.slice(i + 1, close)
          if (inner.length > 0) {
            spans.push({ start: baseOffset + i, end: baseOffset + close + 1, inner, display: false })
            i = close + 1
            continue
          }
        }
      }
      i++
      continue
    }

    // Skip literal $$ pairs already left untouched by remark-math.
    if (raw[i] === '$' && raw[i + 1] === '$') {
      i += 2
      continue
    }

    i++
  }

  return spans
}

function nodeOffsets(node: MdastNode): { start: number; end: number } | null {
  const start = node.position?.start?.offset
  const end = node.position?.end?.offset
  if (typeof start !== 'number' || typeof end !== 'number' || end < start) return null
  return { start, end }
}

function unescapeTextSlice(slice: string): string {
  return slice.replace(COMMONMARK_ESCAPE_RE, '$1')
}

function emitGapNodes(
  run: MdastNode[],
  gapStart: number,
  gapEnd: number,
  src: string,
  out: MdastNode[],
): void {
  if (gapEnd <= gapStart) return
  for (const node of run) {
    const pos = nodeOffsets(node)!
    if (pos.end <= gapStart || pos.start >= gapEnd) continue
    if (pos.start >= gapStart && pos.end <= gapEnd) {
      out.push(node)
    } else {
      const sliceStart = Math.max(pos.start, gapStart)
      const sliceEnd = Math.min(pos.end, gapEnd)
      if (sliceEnd > sliceStart) {
        out.push({ type: 'text', value: unescapeTextSlice(src.slice(sliceStart, sliceEnd)) })
      }
    }
  }
}

function transformPhrasingChildren(
  children: MdastNode[],
  src: string,
  allowDisplay: boolean,
  inBlockquote: boolean,
): { nodes: MdastNode[]; hasDisplay: boolean; changed: boolean } {
  const out: MdastNode[] = []
  let hasDisplay = false
  let changed = false
  let idx = 0

  while (idx < children.length) {
    const child = children[idx]
    if (!PHRASING_TYPES.has(child.type) || !nodeOffsets(child)) {
      out.push(child)
      idx++
      continue
    }

    // Collect a contiguous run of phrasing nodes with offsets.
    const runStartIdx = idx
    while (idx < children.length && PHRASING_TYPES.has(children[idx].type) && nodeOffsets(children[idx])) {
      idx++
    }
    const run = children.slice(runStartIdx, idx)
    const runStart = nodeOffsets(run[0])!.start
    const runEnd = nodeOffsets(run[run.length - 1])!.end
    const raw = src.slice(runStart, runEnd)

    if (!raw.includes('\\(') && !raw.includes('\\[') && !raw.includes('$')) {
      out.push(...run)
      continue
    }

    const spans = scanMathSpans(raw, runStart, inBlockquote)
    if (spans.length === 0) {
      out.push(...run)
      continue
    }

    changed = true
    let cursor = runStart
    for (const span of spans) {
      emitGapNodes(run, cursor, span.start, src, out)
      if (span.display && allowDisplay) {
        hasDisplay = true
        out.push(makeDisplayMath(span.inner))
      } else {
        out.push(makeInlineMath(span.inner))
      }
      cursor = span.end
    }
    emitGapNodes(run, cursor, runEnd, src, out)
  }

  return { nodes: out, hasDisplay, changed }
}

function trimEdgeWhitespace(nodes: MdastNode[]): MdastNode[] {
  const trimmed = [...nodes]
  while (trimmed.length > 0 && trimmed[0].type === 'text') {
    const val = (trimmed[0].value ?? '').replace(/^\s+/, '')
    if (val === '') trimmed.shift()
    else {
      trimmed[0] = { ...trimmed[0], value: val }
      break
    }
  }
  while (trimmed.length > 0 && trimmed[trimmed.length - 1].type === 'text') {
    const last = trimmed[trimmed.length - 1]
    const val = (last.value ?? '').replace(/\s+$/, '')
    if (val === '') trimmed.pop()
    else {
      trimmed[trimmed.length - 1] = { ...last, value: val }
      break
    }
  }
  return trimmed
}

function splitParagraphByDisplayMath(nodes: MdastNode[]): MdastNode[] {
  const result: MdastNode[] = []
  let buffer: MdastNode[] = []

  const flush = () => {
    const cleaned = trimEdgeWhitespace(buffer)
    if (cleaned.length > 0) {
      result.push({ type: 'paragraph', children: cleaned })
    }
    buffer = []
  }

  for (const node of nodes) {
    if (node.type === 'math') {
      flush()
      result.push(node)
    } else {
      buffer.push(node)
    }
  }
  flush()
  return result
}

function transformContainer(node: MdastNode, src: string, inBlockquote: boolean): void {
  if (!Array.isArray(node.children)) return
  const nextInBlockquote = inBlockquote || node.type === 'blockquote'
  const nextChildren: MdastNode[] = []

  for (const child of node.children) {
    // Skip non-prose leaf nodes completely (never touch code blocks, inline code, HTML, or URLs).
    if (
      child.type === 'code'
      || child.type === 'inlineCode'
      || child.type === 'html'
      || child.type === 'math'
      || child.type === 'image'
    ) {
      nextChildren.push(child)
      continue
    }

    if (child.type === 'paragraph' && Array.isArray(child.children)) {
      // Upgrade standalone single-line `$$...$$` paragraphs parsed as inlineMath by remark-math@6.
      if (child.children.length === 1 && child.children[0].type === 'inlineMath') {
        const pos = nodeOffsets(child)
        const raw = pos ? src.slice(pos.start, pos.end).trim() : ''
        if (raw.startsWith('$$') && raw.endsWith('$$') && raw.length > 4) {
          nextChildren.push(makeDisplayMath((child.children[0].value ?? '').trim()))
          continue
        }
      }

      // First recurse into inline link children (leaving link.url untouched).
      for (const grand of child.children) {
        if (grand.type === 'link') transformInlineContainer(grand, src, nextInBlockquote)
      }

      const { nodes, hasDisplay, changed } = transformPhrasingChildren(
        child.children,
        src,
        true,
        nextInBlockquote,
      )
      if (!changed) {
        nextChildren.push(child)
      } else if (hasDisplay) {
        nextChildren.push(...splitParagraphByDisplayMath(nodes))
      } else {
        nextChildren.push({ ...child, children: nodes })
      }
      continue
    }

    if (child.type === 'heading' || child.type === 'tableCell') {
      transformInlineContainer(child, src, nextInBlockquote)
      nextChildren.push(child)
      continue
    }

    // Recurse into block containers (blockquote, list, listItem, table, tableRow, etc.).
    transformContainer(child, src, nextInBlockquote)
    nextChildren.push(child)
  }

  node.children = nextChildren
}

function transformInlineContainer(node: MdastNode, src: string, inBlockquote: boolean): void {
  if (!Array.isArray(node.children)) return
  for (const child of node.children) {
    if (child.type === 'link') transformInlineContainer(child, src, inBlockquote)
  }
  const { nodes, changed } = transformPhrasingChildren(node.children, src, false, inBlockquote)
  if (changed) node.children = nodes
}

export function remarkMathDelimiters() {
  return (tree: MdastNode, file: { value?: unknown; toString?: () => string }) => {
    const src = typeof file?.value === 'string'
      ? file.value
      : typeof file?.toString === 'function'
        ? file.toString()
        : ''
    if (!src.includes('\\(') && !src.includes('\\[') && !src.includes('$')) return
    transformContainer(tree, src, false)
  }
}
