import { useI18n } from '@/i18n'

// Placeholder slot: the change-set review (keep, undo, commit) replaces this.
export function ChangesPanel({ sessionId }: { sessionId: string }) {
  const { t } = useI18n()
  return <section aria-label={t('workbench.changes')} data-session-id={sessionId} className="min-h-0 flex-1" />
}
