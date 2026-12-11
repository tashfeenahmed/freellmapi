import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight } from 'lucide-react'
import { ConfirmButton } from '@/components/confirm-button'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import {
  getChanges,
  getCommitDetails,
  getFileDiff,
  keepChange,
  undoAllChanges,
  undoChange,
  type BranchCommit,
  type ChangeSet,
  type FileChange,
} from '@/lib/agent-api'
import { cn } from '@/lib/utils'
import { CommitDialog } from './CommitDialog'
import { editorUrl } from './workspace'
import { FileDiff } from './FileDiff'
import { useWorkbenchEvent } from './workbench-events'

// The review of what the agent changed in its worktree: the uncommitted files
// (keep, undo, commit what was kept) and the commits already on the branch.
// The change set shares its query with the page's count; keep, undo and commit
// answer with a fresh change set, which goes straight into that cache.

export function ChangesPanel({ sessionId, folder = false, root }: {
  sessionId: string
  /** The session's folder on disk, for opening a file in the editor. */
  root?: string
  /** A plain-folder session: keeping accepts a change outright, and there is no branch to commit. */
  folder?: boolean
}) {
  return <SessionChanges key={sessionId} sessionId={sessionId} folder={folder} root={root} />
}

const changesKey = (sessionId: string) => ['agent', 'changes', sessionId]

function SessionChanges({ sessionId, folder, root }: { sessionId: string; folder: boolean; root?: string }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const changes = useQuery({ queryKey: changesKey(sessionId), queryFn: () => getChanges(sessionId) })
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [commitOpen, setCommitOpen] = useState(false)

  // Also refetches the selected file's diff, whose key sits under the change set's.
  useWorkbenchEvent(e => {
    if (e.type === 'changes') void queryClient.invalidateQueries({ queryKey: changesKey(sessionId) })
  })

  const store = (next: ChangeSet) => queryClient.setQueryData(changesKey(sessionId), next)

  const apply = async (work: () => Promise<ChangeSet>) => {
    setBusy(true)
    setError(null)
    try {
      store(await work())
    } catch (err) {
      setError((err as Error).message || t('common.unknownError'))
    } finally {
      setBusy(false)
    }
  }

  if (changes.isError) {
    return <p className="p-4 text-sm text-muted-foreground">{t('workbench.changesFailed')}</p>
  }
  if (!changes.data) return null

  const { uncommitted, commits } = changes.data
  const selected = uncommitted.find(c => c.path === selectedPath) ?? uncommitted[0] ?? null
  const keptCount = uncommitted.filter(c => c.kept).length
  const additions = uncommitted.reduce((n, c) => n + (c.additions ?? 0), 0)
  const deletions = uncommitted.reduce((n, c) => n + (c.deletions ?? 0), 0)

  return (
    <section aria-label={t('workbench.changes')} className="flex flex-col gap-5 p-3">
      <div className="space-y-2">
        <h3 className="flex items-center gap-2 px-1 text-xs font-medium text-muted-foreground">
          {t(folder ? 'workbench.folderChanges' : 'workbench.uncommitted')}
          {uncommitted.length > 0 && <Stats additions={additions} deletions={deletions} />}
        </h3>

        {uncommitted.length === 0 ? (
          <p className="px-1 text-sm text-muted-foreground">{t(folder ? 'workbench.noFolderChanges' : 'workbench.noUncommitted')}</p>
        ) : (
          <>
            <ul className="space-y-0.5">
              {uncommitted.map(c => (
                <li key={c.path}>
                  <FileRow change={c} selected={c.path === selected?.path} onSelect={() => setSelectedPath(c.path)} />
                </li>
              ))}
            </ul>

            {selected && (
              <div className="space-y-2">
                <SelectedDiff sessionId={sessionId} change={selected} />
                <div className="flex flex-wrap gap-1.5">
                  {/* Keyed by file: an armed Undo never carries over to another selection. */}
                  <ConfirmButton
                    key={selected.path}
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onConfirm={() => void apply(() => undoChange(sessionId, selected.path))}
                  >
                    {t('workbench.undoFile')}
                  </ConfirmButton>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy || (selected.kept && !selected.changedSinceKept)}
                    onClick={() => void apply(() => keepChange(sessionId, selected.path))}
                  >
                    {t('workbench.keepFile')}
                  </Button>
                  {root && selected.status !== 'deleted' && (
                    <a
                      href={editorUrl(root, selected.path)}
                      className="inline-flex items-center px-2 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                    >
                      {t('workbench.openInEditor')}
                    </a>
                  )}
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-1.5 border-t border-border/40 pt-3">
              <ConfirmButton variant="outline" size="sm" disabled={busy} onConfirm={() => void apply(() => undoAllChanges(sessionId))}>
                {t('workbench.undoAll')}
              </ConfirmButton>
              <span className="flex-1" />
              {!folder && (
                <Button size="sm" disabled={busy || keptCount === 0} onClick={() => setCommitOpen(true)}>
                  {t('workbench.commitBranch')}
                </Button>
              )}
            </div>
            {folder && <p className="px-1 text-xs text-muted-foreground">{t('workbench.folderKeepHint')}</p>}
          </>
        )}
        {error && <p role="alert" className="px-1 text-xs text-destructive">{error}</p>}
      </div>

      {!folder && <div className="space-y-2">
        <h3 className="px-1 text-xs font-medium text-muted-foreground">{t('workbench.onBranch')}</h3>
        {commits.length === 0 ? (
          <p className="px-1 text-sm text-muted-foreground">{t('workbench.noCommits')}</p>
        ) : (
          <ul className="space-y-0.5">
            {commits.map(c => <li key={c.sha}><CommitRow sessionId={sessionId} commit={c} /></li>)}
          </ul>
        )}
      </div>}

      {commitOpen && (
        <CommitDialog sessionId={sessionId} keptCount={keptCount} onOpenChange={setCommitOpen} onCommitted={store} />
      )}
    </section>
  )
}

function Stats({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span data-stats className="shrink-0 font-mono tabular-nums">
      {(additions > 0 || deletions === 0) && <span>{`+${additions}`}</span>}
      {additions > 0 && deletions > 0 && ' '}
      {deletions > 0 && <span className="text-destructive">{`−${deletions}`}</span>}
    </span>
  )
}

function FileRow({ change, selected, onSelect }: { change: FileChange; selected: boolean; onSelect: () => void }) {
  const { t } = useI18n()
  return (
    <button
      type="button"
      data-file={change.path}
      aria-pressed={selected}
      onClick={onSelect}
      className={cn(
        'flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors',
        selected ? 'bg-muted' : 'hover:bg-muted/60',
      )}
    >
      <span className="min-w-0 flex-1 truncate font-mono" title={change.path}>{change.path}</span>
      {change.changedSinceKept && <span className="shrink-0 text-muted-foreground">{t('workbench.changedSinceKept')}</span>}
      {change.kept && <Badge variant="outline" className="h-4 px-1.5 text-[10px] font-normal text-muted-foreground">{t('workbench.kept')}</Badge>}
      {change.binary
        ? <span data-stats className="shrink-0 text-muted-foreground">{t('workbench.binaryFile')}</span>
        : <span className="text-muted-foreground"><Stats additions={change.additions ?? 0} deletions={change.deletions ?? 0} /></span>}
    </button>
  )
}

function SelectedDiff({ sessionId, change }: { sessionId: string; change: FileChange }) {
  const { t } = useI18n()
  const diff = useQuery({
    queryKey: [...changesKey(sessionId), 'diff', change.path],
    queryFn: () => getFileDiff(sessionId, change.path),
    enabled: !change.binary,
  })
  let body
  if (change.binary || diff.data?.binary) body = <p className="px-1 text-xs text-muted-foreground">{t('workbench.binaryFile')}</p>
  else if (diff.isError) body = <p className="px-1 text-xs text-muted-foreground">{t('workbench.diffFailed')}</p>
  else if (!diff.data) body = <p className="px-1 text-xs text-muted-foreground">{t('common.loading')}</p>
  else body = <FileDiff diff={diff.data.diff} />
  return <div data-diff>{body}</div>
}

function CommitRow({ sessionId, commit }: { sessionId: string; commit: BranchCommit }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  // A commit never changes, so its details are fetched once.
  const details = useQuery({
    queryKey: ['agent', 'commit', sessionId, commit.sha],
    queryFn: () => getCommitDetails(sessionId, commit.sha),
    enabled: open,
    staleTime: Infinity,
  })
  return (
    <div className="min-w-0">
      <button
        type="button"
        data-commit={commit.sha}
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
        className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted/60"
      >
        <ChevronRight aria-hidden className={cn('size-3.5 shrink-0 text-muted-foreground', open && 'rotate-90')} />
        <span data-subject className="min-w-0 flex-1 truncate" title={commit.subject}>{commit.subject}</span>
        <span className="shrink-0 font-mono text-muted-foreground">{commit.sha.slice(0, 7)}</span>
      </button>
      {open && (
        <div data-commit-detail className="mt-1 space-y-2 pl-5.5">
          {details.isError && <p className="text-xs text-muted-foreground">{t('workbench.commitDetailsFailed')}</p>}
          {!details.data && !details.isError && <p className="text-xs text-muted-foreground">{t('common.loading')}</p>}
          {details.data && (
            <>
              <ul className="space-y-0.5">
                {details.data.files.map(f => (
                  <li key={f.path} className="flex min-w-0 items-center gap-2 px-2 text-xs">
                    <span className="min-w-0 flex-1 truncate font-mono" title={f.path}>{f.path}</span>
                    {f.additions === null || f.deletions === null
                      ? <span className="shrink-0 text-muted-foreground">{t('workbench.binaryFile')}</span>
                      : <span className="text-muted-foreground"><Stats additions={f.additions} deletions={f.deletions} /></span>}
                  </li>
                ))}
              </ul>
              <FileDiff diff={details.data.diff} fileHeaders />
            </>
          )}
        </div>
      )}
    </div>
  )
}
