import { useState, type KeyboardEvent } from 'react'
import { ArrowUp, Square } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { useI18n } from '@/i18n'
import type { ApiError } from '@/lib/api'

// The prompt box. Enter sends, Shift+Enter is a newline. While the agent works
// the box is disabled and Send becomes Stop.

export function Composer({
  busy,
  hasWorktree = true,
  onSend,
  onStop,
}: {
  busy: boolean
  hasWorktree?: boolean
  onSend: (prompt: string) => Promise<void>
  onStop: () => Promise<void>
}) {
  const { t } = useI18n()
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [note, setNote] = useState<string | null>(null)

  const send = async () => {
    const prompt = text.trim()
    if (!prompt || busy || sending) return
    setSending(true)
    setNote(null)
    try {
      await onSend(prompt)
      setText('')
    } catch (err) {
      setNote((err as ApiError).status === 409 ? t('workbench.promptBusy') : (err as Error).message)
    } finally {
      setSending(false)
    }
  }

  const stop = async () => {
    setStopping(true)
    try {
      await onStop()
    } catch (err) {
      setNote((err as Error).message)
    } finally {
      setStopping(false)
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
    e.preventDefault()
    void send()
  }

  return (
    <div className="shrink-0 space-y-1.5 px-4 pt-1 pb-4">
      {note && <p role="status" className="text-xs text-muted-foreground">{note}</p>}
      <div className="flex items-end gap-2 rounded-xl border bg-card p-2 focus-within:border-ring">
        <Textarea
          value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={onKeyDown}
          disabled={busy || sending}
          rows={1}
          placeholder={hasWorktree ? t('workbench.composerPlaceholder') : t('workbench.chatComposerPlaceholder')}
          aria-label={t('workbench.composerLabel')}
          className="max-h-48 min-h-9 resize-none border-0 bg-transparent px-1.5 py-1.5 shadow-none focus-visible:ring-0 disabled:bg-transparent dark:bg-transparent dark:disabled:bg-transparent"
        />
        {busy ? (
          <Button size="sm" variant="outline" disabled={stopping} onClick={() => void stop()}>
            <Square aria-hidden />
            {t('workbench.stop')}
          </Button>
        ) : (
          <Button
            size="icon-sm"
            disabled={!text.trim() || sending}
            onClick={() => void send()}
            aria-label={t('workbench.send')}
          >
            <ArrowUp />
          </Button>
        )}
      </div>
    </div>
  )
}
