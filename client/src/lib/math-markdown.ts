/**
 * Normalize LaTeX `\( ... \)`, `\[ ... \]`, standalone single-line `$$...$$`,
 * and Pandoc-safe inline `$...$` math delimiters so `remark-math` (with
 * `singleDollarTextMath: false`) renders real math without corrupting currency
 * prose (`$50 and $100`), shell variables (`$HOME`), fenced code blocks, inline
 * code spans, escaped backslashes, or unclosed streaming input.
 */

function isEscaped(src: string, index: number): boolean {
  let backslashes = 0
  for (let i = index - 1; i >= 0 && src[i] === '\\'; i--) {
    backslashes++
  }
  return backslashes % 2 === 1
}

function findInlineCodeEnd(src: string, start: number, tickLen: number): number {
  let i = start + tickLen
  while (i < src.length) {
    if (src[i] === '`') {
      let run = 0
      while (i + run < src.length && src[i + run] === '`') run++
      if (run === tickLen) return i + run
      i += run
      continue
    }
    i++
  }
  return -1
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9'
}

function normalizeProseSegment(segment: string): string {
  let out = ''
  let i = 0

  while (i < segment.length) {
    // Preserve inline code spans verbatim (supports multi-backtick spans).
    if (segment[i] === '`' && !isEscaped(segment, i)) {
      let run = 0
      while (i + run < segment.length && segment[i + run] === '`') run++
      const end = findInlineCodeEnd(segment, i, run)
      if (end !== -1) {
        out += segment.slice(i, end)
        i = end
        continue
      }
      out += segment.slice(i, i + run)
      i += run
      continue
    }

    // Display math: $$ ... $$ on its own line (remark-math@6 treats single-line
    // $$...$$ as inlineMath unless surrounded by newlines).
    if (segment[i] === '$' && segment[i + 1] === '$' && !isEscaped(segment, i)) {
      const prevLineBreak = i === 0 || segment[i - 1] === '\n'
      const endOfLine = segment.indexOf('\n', i + 2)
      const lineEnd = endOfLine === -1 ? segment.length : endOfLine
      let close = -1
      for (let j = i + 2; j < lineEnd - 1; j++) {
        if (segment[j] === '`' && !isEscaped(segment, j)) {
          let run = 0
          while (j + run < lineEnd && segment[j + run] === '`') run++
          const end = findInlineCodeEnd(segment, j, run)
          if (end !== -1 && end <= lineEnd) {
            j = end - 1
            continue
          }
          j += run - 1
          continue
        }
        if (segment[j] === '$' && segment[j + 1] === '$' && !isEscaped(segment, j)) {
          close = j
          break
        }
      }
      if (close !== -1) {
        const inner = segment.slice(i + 2, close).trim()
        const restOfLine = segment.slice(close + 2, lineEnd).trim()
        const onlyWhitespaceBefore = prevLineBreak || segment.slice(segment.lastIndexOf('\n', i - 1) + 1, i).trim() === ''
        if (inner.length > 0 && onlyWhitespaceBefore && restOfLine === '') {
          const prefix = out.length === 0 || out.endsWith('\n') ? '' : '\n'
          const after = segment[close + 2]
          const suffix = after === undefined || after === '\n' ? '' : '\n'
          out += `${prefix}$$\n${inner}\n$$${suffix}`
          i = close + 2
          continue
        }
        // Leave inline $$...$$ untouched so remark-math parses it as inline math.
        out += segment.slice(i, close + 2)
        i = close + 2
        continue
      }
      out += '$$'
      i += 2
      continue
    }

    // Inline math: $ ... $ using Pandoc-style currency-safe rules, emitted as
    // $$...$$ because remark-math runs with singleDollarTextMath: false.
    if (segment[i] === '$' && segment[i + 1] !== '$' && !isEscaped(segment, i)) {
      const next = segment[i + 1]
      if (next !== undefined && !isWhitespace(next)) {
        let j = i + 1
        let close = -1
        while (j < segment.length) {
          if (segment[j] === '\n') break
          if (segment[j] === '`' && !isEscaped(segment, j)) {
            let run = 0
            while (j + run < segment.length && segment[j + run] === '`') run++
            const end = findInlineCodeEnd(segment, j, run)
            if (end !== -1) {
              j = end
              continue
            }
            j += run
            continue
          }
          if (
            segment[j] === '$'
            && !isEscaped(segment, j)
            && !isWhitespace(segment[j - 1])
            && segment[j + 1] !== '$'
            && !isDigit(segment[j + 1])
          ) {
            close = j
            break
          }
          j++
        }
        if (close !== -1) {
          const inner = segment.slice(i + 1, close)
          if (inner.length > 0) {
            out += `$$${inner}$$`
            i = close + 1
            continue
          }
        }
      }
      out += '$'
      i++
      continue
    }

    // Display math: \[ ... \] (single-line or multi-line).
    if (segment[i] === '\\' && segment[i + 1] === '[' && !isEscaped(segment, i)) {
      let j = i + 2
      let close = -1
      while (j < segment.length - 1) {
        if (segment[j] === '`' && !isEscaped(segment, j)) {
          let run = 0
          while (j + run < segment.length && segment[j + run] === '`') run++
          const end = findInlineCodeEnd(segment, j, run)
          if (end !== -1) {
            j = end
            continue
          }
          j += run
          continue
        }
        if (segment[j] === '\\' && segment[j + 1] === ']' && !isEscaped(segment, j)) {
          close = j
          break
        }
        j++
      }
      if (close !== -1) {
        const inner = segment.slice(i + 2, close).trim()
        if (inner.length > 0) {
          const prefix = out.length === 0 || out.endsWith('\n') ? '' : '\n'
          const after = segment[close + 2]
          const suffix = after === undefined || after === '\n' ? '' : '\n'
          out += `${prefix}$$\n${inner}\n$$${suffix}`
          i = close + 2
          continue
        }
      }
      out += '\\['
      i += 2
      continue
    }

    // Inline math: \( ... \) (single-line only), emitted as $$...$$.
    if (segment[i] === '\\' && segment[i + 1] === '(' && !isEscaped(segment, i)) {
      let j = i + 2
      let close = -1
      while (j < segment.length - 1) {
        if (segment[j] === '\n') break
        if (segment[j] === '`' && !isEscaped(segment, j)) {
          let run = 0
          while (j + run < segment.length && segment[j + run] === '`') run++
          const end = findInlineCodeEnd(segment, j, run)
          if (end !== -1) {
            j = end
            continue
          }
          j += run
          continue
        }
        if (segment[j] === '\\' && segment[j + 1] === ')' && !isEscaped(segment, j)) {
          close = j
          break
        }
        j++
      }
      if (close !== -1) {
        const inner = segment.slice(i + 2, close).trim()
        if (inner.length > 0) {
          out += `$$${inner}$$`
          i = close + 2
          continue
        }
      }
      out += '\\('
      i += 2
      continue
    }

    out += segment[i]
    i++
  }

  return out
}

export function normalizeMathDelimiters(source: string): string {
  if (!source.includes('\\(') && !source.includes('\\[') && !source.includes('$')) return source

  const lines = source.split('\n')
  const result: string[] = []
  let proseBuffer: string[] = []
  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0
  let inDisplayMath = false

  const flushProse = () => {
    if (proseBuffer.length === 0) return
    result.push(normalizeProseSegment(proseBuffer.join('\n')))
    proseBuffer = []
  }

  for (const line of lines) {
    if (fenceChar !== null) {
      result.push(line)
      const closeRe = new RegExp(`^[ ]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`)
      if (closeRe.test(line)) {
        fenceChar = null
        fenceLen = 0
      }
      continue
    }

    if (inDisplayMath) {
      result.push(line)
      if (/^[ ]{0,3}\$\$[ \t]*$/.test(line)) {
        inDisplayMath = false
      }
      continue
    }

    if (/^[ ]{0,3}\$\$[ \t]*$/.test(line)) {
      flushProse()
      inDisplayMath = true
      result.push(line)
      continue
    }

    const open = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line)
    if (open) {
      flushProse()
      fenceChar = open[1][0] as '`' | '~'
      fenceLen = open[1].length
      result.push(line)
      continue
    }

    proseBuffer.push(line)
  }

  flushProse()
  return result.join('\n')
}
