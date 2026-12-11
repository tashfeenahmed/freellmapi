import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Navigate } from 'react-router-dom'
import { SquareTerminal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import { getAgentStatus, listAgentProjects, type SeedMessage } from '@/lib/agent-api'
import { NewSessionDialog } from './NewSessionDialog'
import { seedFromChat, type HandoffMessage } from './handoff'

// "Continue in Workbench": hands a Playground conversation to a new workbench
// session in a repository, so the agent picks up where the chat left off.
// Shown only where the workbench can run (turned on, this computer, git).

export function HandoffButton({ messages, title, disabled }: { messages: HandoffMessage[]; title: string; disabled?: boolean }) {
  const { t } = useI18n()
  const status = useQuery({ queryKey: ['agent', 'status'], queryFn: getAgentStatus, retry: false, staleTime: 60_000 })
  const available = Boolean(status.data?.enabled && status.data.local && status.data.gitAvailable)
  const projects = useQuery({ queryKey: ['agent', 'projects'], queryFn: listAgentProjects, enabled: available, retry: false })
  const [seed, setSeed] = useState<SeedMessage[] | null>(null)
  const [createdId, setCreatedId] = useState<string | null>(null)

  // Routing only once there is somewhere to go.
  if (createdId) return <Navigate to={`/agents/workbench?session=${encodeURIComponent(createdId)}`} />

  if (!available || messages.length === 0) return null

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={disabled}
        onClick={() => setSeed(seedFromChat(messages))}
        title={t('workbench.handoffHint')}
        className="h-7 gap-1.5 px-2 text-xs text-muted-foreground"
      >
        <SquareTerminal className="size-3.5" />
        {t('workbench.handoff')}
      </Button>
      {seed && (
        <NewSessionDialog
          open
          projects={projects.data ?? []}
          initialTitle={title}
          seed={seed}
          onOpenChange={open => { if (!open) setSeed(null) }}
          onCreated={session => setCreatedId(session.id)}
        />
      )}
    </>
  )
}
