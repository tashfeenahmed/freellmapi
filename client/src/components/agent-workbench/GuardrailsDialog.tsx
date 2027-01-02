import { useState, type FormEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { FieldError } from '@/components/ui/field-error'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { useI18n } from '@/i18n'
import { getGuardrails, saveGuardrails, type GuardrailsView } from '@/lib/agent-api'

// Hard limits for every session of this project: paths the file tools may not
// change, commands that are always refused, the check run when the agent says
// it is done, and a token budget per turn. Mounted only while open.

const lines = (text: string) => text.split(/\r?\n/).map(l => l.trim()).filter(Boolean)

export function GuardrailsDialog({ sessionId, onOpenChange }: { sessionId: string; onOpenChange: (open: boolean) => void }) {
  const { t } = useI18n()
  const view = useQuery({ queryKey: ['agent-guardrails', sessionId], queryFn: () => getGuardrails(sessionId) })

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogPopup maxWidth="max-w-lg">
        <DialogTitle>{t('workbench.guardrailsTitle')}</DialogTitle>
        <DialogDescription className="mt-1 text-xs">{t('workbench.guardrailsDescription')}</DialogDescription>
        {view.isError ? (
          <p className="mt-4 text-sm text-muted-foreground">{t('workbench.guardrailsFailed')}</p>
        ) : !view.data ? (
          <p className="mt-4 text-sm text-muted-foreground">{t('common.loading')}</p>
        ) : (
          <GuardrailsForm sessionId={sessionId} view={view.data} onClose={() => onOpenChange(false)} />
        )}
      </DialogPopup>
    </Dialog>
  )
}

/** The form, mounted once the settings are loaded so its fields start from them. */
function GuardrailsForm({ sessionId, view, onClose }: { sessionId: string; view: GuardrailsView; onClose: () => void }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [paths, setPaths] = useState(view.settings.protectedPaths.join('\n'))
  const [blocked, setBlocked] = useState(view.settings.blockedCommands.join('\n'))
  const [verify, setVerify] = useState(view.settings.verifyCommand)
  const [checked, setChecked] = useState(view.settings.checkedFinish)
  const [budget, setBudget] = useState(String(view.settings.turnTokenBudget))
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const budgetValue = Number(budget)
  const budgetValid = budget.trim() !== '' && Number.isInteger(budgetValue) && budgetValue >= 0

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!budgetValid || pending) return
    setPending(true)
    setError(null)
    try {
      const saved = await saveGuardrails(sessionId, {
        protectedPaths: lines(paths),
        blockedCommands: lines(blocked),
        verifyCommand: verify.trim(),
        checkedFinish: checked,
        turnTokenBudget: budgetValue,
      })
      queryClient.setQueryData(['agent-guardrails', sessionId], saved)
      onClose()
    } catch (err) {
      setError((err as Error).message || t('common.unknownError'))
      setPending(false)
    }
  }

  const effective = view.effectiveVerifyCommand

  return (
    <form onSubmit={e => void submit(e)} className="mt-4 space-y-4">
      <div className="space-y-1.5">
        <Label className="text-xs" htmlFor="guardrails-paths">{t('workbench.protectedPaths')}</Label>
        <Textarea
          id="guardrails-paths"
          rows={3}
          value={paths}
          onChange={e => setPaths(e.target.value)}
          placeholder={'test/\n*.lock'}
          className="font-mono text-xs"
        />
        <p className="text-xs text-muted-foreground">{t('workbench.protectedPathsHint')}</p>
        <p className="text-xs text-muted-foreground">
          {t('workbench.builtInProtected', { list: view.builtInProtectedPaths.join(', ') })}
        </p>
      </div>

      <div className="space-y-1.5">
        <Label className="text-xs" htmlFor="guardrails-blocked">{t('workbench.blockedCommands')}</Label>
        <Textarea
          id="guardrails-blocked"
          rows={2}
          value={blocked}
          onChange={e => setBlocked(e.target.value)}
          placeholder={'docker\nterraform apply'}
          className="font-mono text-xs"
        />
        <p className="text-xs text-muted-foreground">{t('workbench.blockedCommandsHint')}</p>
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer hover:text-foreground">{t('workbench.builtInBlockedToggle')}</summary>
          <ul className="mt-1 list-disc space-y-0.5 ps-4">
            {view.builtInBlocked.map(b => (
              <li key={b.label}>
                <span className="font-mono text-foreground [font-variant-ligatures:none]">{b.label}</span>
                {' — '}
                {b.reason}
              </li>
            ))}
          </ul>
        </details>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-3">
          <Label className="text-xs" htmlFor="guardrails-checked">{t('workbench.checkedFinish')}</Label>
          <Switch id="guardrails-checked" checked={checked} onCheckedChange={setChecked} />
        </div>
        <p className="text-xs text-muted-foreground">{t('workbench.checkedFinishHint')}</p>
        <Label className="sr-only" htmlFor="guardrails-verify">{t('workbench.verifyCommand')}</Label>
        <Input
          id="guardrails-verify"
          value={verify}
          disabled={!checked}
          onChange={e => setVerify(e.target.value)}
          placeholder={effective || t('workbench.verifyCommandPlaceholder')}
          className="font-mono text-xs"
        />
        <p className="text-xs text-muted-foreground">
          {effective && !verify.trim()
            ? t('workbench.verifyCommandLearned', { command: effective })
            : !verify.trim()
              ? t('workbench.verifyCommandNone')
              : t('workbench.verifyCommandHint')}
        </p>
      </div>

      <div className="space-y-1.5">
        <Label className="text-xs" htmlFor="guardrails-budget">{t('workbench.turnTokenBudget')}</Label>
        <Input
          id="guardrails-budget"
          inputMode="numeric"
          value={budget}
          onChange={e => setBudget(e.target.value.replace(/[^\d]/g, ''))}
          aria-invalid={budgetValid ? undefined : true}
          className="font-mono text-xs"
        />
        <p className="text-xs text-muted-foreground">{t('workbench.turnTokenBudgetHint')}</p>
      </div>

      <FieldError id="guardrails-error" error={error} />
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          {t('common.cancel')}
        </Button>
        <Button type="submit" size="sm" disabled={!budgetValid || pending}>
          {pending ? t('common.saving') : t('common.save')}
        </Button>
      </div>
    </form>
  )
}
