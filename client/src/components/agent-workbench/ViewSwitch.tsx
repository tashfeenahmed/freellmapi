import { FileDiff } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { useI18n } from '@/i18n'
import type { WorkbenchView } from './workbench-layout'

// The top bar's layout controls: Side by side | Tabs, and — in side view only —
// the Changes toggle with the uncommitted-file count. The count updates as the
// agent edits, but only a click opens the column.
export function ViewSwitch({
  view,
  onViewChange,
  forcedTabs,
  changesOpen,
  onChangesOpenChange,
  changeCount,
}: {
  view: WorkbenchView
  onViewChange: (view: WorkbenchView) => void
  forcedTabs: boolean
  changesOpen: boolean
  onChangesOpenChange: (open: boolean) => void
  changeCount: number
}) {
  const { t } = useI18n()
  return (
    <div className="flex shrink-0 items-center gap-2">
      <SegmentedControl
        ariaLabel={t('workbench.layout')}
        value={view}
        onValueChange={onViewChange}
        disabled={forcedTabs}
        options={[
          { value: 'side', label: t('workbench.viewSide') },
          { value: 'tabs', label: t('workbench.viewTabs') },
        ]}
      />
      {view === 'side' && (
        <Button
          variant="outline"
          size="sm"
          aria-pressed={changesOpen}
          onClick={() => onChangesOpenChange(!changesOpen)}
          className="aria-pressed:bg-muted aria-pressed:text-foreground"
        >
          <FileDiff />
          {t('workbench.changes')}
          {changeCount > 0 && <Badge variant="secondary" className="h-4 px-1.5 text-[10px] tabular-nums">{changeCount}</Badge>}
        </Button>
      )}
    </div>
  )
}
