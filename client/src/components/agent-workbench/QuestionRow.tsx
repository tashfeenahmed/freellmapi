import { useState, type FormEvent } from 'react'
import { MessageCircleQuestion } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useI18n } from '@/i18n'

// A question the agent asked with ask_user: its options as buttons and a
// free-text reply. Once answered it keeps a one-line record of the answer.

export function QuestionRow({
  question,
  options,
  answer,
  onAnswer,
}: {
  question: string
  options: string[]
  /** Undefined while the question is open. */
  answer?: string
  onAnswer: (answer: string) => Promise<void>
}) {
  const { t } = useI18n()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const send = async (value: string) => {
    if (!value.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      await onAnswer(value.trim())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    void send(text)
  }

  return (
    <div role="group" aria-label={t('workbench.questionLabel')} className="space-y-2 rounded-xl border p-3">
      <p className="flex items-start gap-1.5 text-sm">
        <MessageCircleQuestion aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" strokeWidth={1.5} />
        <span className="min-w-0 wrap-break-word">{question}</span>
      </p>
      {answer === undefined ? (
        <>
          {options.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {options.map(option => (
                <Button key={option} size="sm" variant="outline" disabled={busy} onClick={() => void send(option)}>
                  {option}
                </Button>
              ))}
            </div>
          )}
          <form onSubmit={submit} className="flex items-center gap-2">
            <Input
              value={text}
              onChange={e => setText(e.target.value)}
              placeholder={t('workbench.answerPlaceholder')}
              aria-label={t('workbench.answerPlaceholder')}
              disabled={busy}
              className="h-8 text-sm"
            />
            <Button type="submit" size="sm" disabled={busy || !text.trim()}>{t('workbench.answer')}</Button>
          </form>
          {error && <p className="text-xs text-destructive">{error}</p>}
        </>
      ) : (
        <p className="text-xs text-muted-foreground">{t('workbench.answered', { answer })}</p>
      )}
    </div>
  )
}
