import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

// A unified diff as git prints it: added and removed lines on a faint tint,
// hunk headers muted, mono, scrolling sideways rather than wrapping. The
// per-file header (`index`, `---`, `+++`, modes) is dropped; with
// `fileHeaders`, each file of a multi-file diff gets one row with its path.

type DiffLine = { kind: 'file' | 'hunk' | 'add' | 'del' | 'context' | 'note'; text: string }

function parseUnifiedDiff(diff: string): DiffLine[] {
  const lines: DiffLine[] = []
  let inHeader = false
  const raw = diff.split('\n')
  if (raw[raw.length - 1] === '') raw.pop()
  for (const line of raw.map(l => l.replace(/\r$/, ''))) {
    if (line.startsWith('diff --git ')) {
      inHeader = true
      lines.push({ kind: 'file', text: line.slice(line.lastIndexOf(' b/') + 3) })
    } else if (line.startsWith('@@')) {
      inHeader = false
      lines.push({ kind: 'hunk', text: line })
    } else if (inHeader) {
      if (line.startsWith('Binary files ')) lines.push({ kind: 'note', text: line })
    } else if (line.startsWith('+')) {
      lines.push({ kind: 'add', text: line })
    } else if (line.startsWith('-')) {
      lines.push({ kind: 'del', text: line })
    } else if (line.startsWith('\\')) {
      lines.push({ kind: 'note', text: line })
    } else {
      lines.push({ kind: 'context', text: line })
    }
  }
  return lines
}

const LINE_CLASS: Record<DiffLine['kind'], string> = {
  file: 'bg-muted/60 py-1 font-medium text-foreground',
  hunk: 'bg-muted/40 text-muted-foreground',
  add: 'bg-emerald-500/10',
  del: 'bg-destructive/10',
  context: '',
  note: 'text-muted-foreground',
}

export function FileDiff({ diff, fileHeaders = false }: { diff: string; fileHeaders?: boolean }) {
  const { t } = useI18n()
  const lines = parseUnifiedDiff(diff).filter(l => fileHeaders || l.kind !== 'file')
  if (lines.length === 0) {
    return <p className="px-1 text-xs text-muted-foreground">{t('workbench.diffEmpty')}</p>
  }
  return (
    <div className="overflow-x-auto rounded-lg border font-mono text-xs leading-5">
      <div className="w-max min-w-full py-1">
        {lines.map((line, i) => (
          // Lines never reorder, so an index key stays with its line.
          <div key={i} data-line={line.kind} className={cn('px-2.5 whitespace-pre', LINE_CLASS[line.kind])}>
            {line.text || ' '}
          </div>
        ))}
      </div>
    </div>
  )
}
