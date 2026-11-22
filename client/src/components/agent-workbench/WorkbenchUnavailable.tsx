import { GitBranch, Monitor, Settings } from 'lucide-react'
import { EmptyState } from '@/components/empty-state'
import { useI18n } from '@/i18n'
import type { AgentStatus } from '@/lib/agent-api'

// Why the workbench cannot open here, most fundamental reason first: away from
// the server's machine nothing else helps, and without git a switch in
// Settings would not either. The Settings dialog belongs to the app shell, so
// the off case says where the switch is rather than opening it.
export function WorkbenchUnavailable({ status }: { status: AgentStatus }) {
  const { t } = useI18n()
  const [Icon, title, body] = !status.local
    ? [Monitor, 'workbench.remoteTitle', 'workbench.remoteBody'] as const
    : !status.gitAvailable
      ? [GitBranch, 'workbench.gitTitle', 'workbench.gitBody'] as const
      : [Settings, 'workbench.disabledTitle', 'workbench.disabledBody'] as const
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6 [&_svg]:stroke-[1.5]">
      <EmptyState icon={Icon} title={t(title)} description={t(body)} className="w-full max-w-md" />
    </div>
  )
}
