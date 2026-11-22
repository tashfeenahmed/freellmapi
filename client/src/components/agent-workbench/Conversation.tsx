import { useI18n } from '@/i18n'

// Placeholder slot: the conversation, tool rows and approvals replace this.
export function Conversation({ sessionId }: { sessionId: string }) {
  const { t } = useI18n()
  return <section aria-label={t('workbench.conversation')} data-session-id={sessionId} className="min-h-0 flex-1" />
}
