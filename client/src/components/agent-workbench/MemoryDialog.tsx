import { useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Trash2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useI18n } from '@/i18n'
import {
  addAgentMemory,
  deleteAgentMemory,
  deleteCommandRule,
  listAgentMemories,
  listCommandRules,
} from '@/lib/agent-api'

// What the agent carries between sessions of this project: notes it saved,
// lessons the harness learned after hard turns, notes the user added, and the
// commands the user chose to always allow.

export function MemoryDialog({ sessionId, open, onOpenChange }: { sessionId: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const memories = useQuery({ queryKey: ['agent-memories', sessionId], queryFn: () => listAgentMemories(sessionId), enabled: open })
  const rules = useQuery({ queryKey: ['agent-rules', sessionId], queryFn: () => listCommandRules(sessionId), enabled: open })
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['agent-memories', sessionId] })
    void queryClient.invalidateQueries({ queryKey: ['agent-rules', sessionId] })
  }
  const removeMemory = useMutation({ mutationFn: (key: string) => deleteAgentMemory(sessionId, key), onSuccess: refresh })
  const removeRule = useMutation({
    mutationFn: ({ prefix, global }: { prefix: string; global: boolean }) => deleteCommandRule(sessionId, prefix, global),
    onSuccess: refresh,
  })
  const allRules = [
    ...(rules.data?.rules ?? []).map(prefix => ({ prefix, global: false })),
    ...(rules.data?.globalRules ?? []).map(prefix => ({ prefix, global: true })),
  ]

  const [key, setKey] = useState('')
  const [text, setText] = useState('')
  const add = useMutation({
    mutationFn: () => addAgentMemory(sessionId, key.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-'), text.trim()),
    onSuccess: () => {
      setKey('')
      setText('')
      refresh()
    },
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (key.trim() && text.trim()) add.mutate()
  }

  const sourceLabel = (source: string) =>
    source === 'learned' ? t('workbench.memoryLearned') : source === 'user' ? t('workbench.memoryYours') : t('workbench.memoryAgent')

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup maxWidth="max-w-lg">
        <DialogTitle>{t('workbench.memoryTitle')}</DialogTitle>
        <DialogDescription>{t('workbench.memoryDescription')}</DialogDescription>
        <div className="mt-4 max-h-[50vh] space-y-4 overflow-y-auto">
          <section className="space-y-1.5">
            {memories.data?.length === 0 && <p className="text-xs text-muted-foreground">{t('workbench.memoryEmpty')}</p>}
            {memories.data?.map(m => (
              <div key={`${m.scope}:${m.key}`} className="flex items-start gap-2 rounded-lg border px-2.5 py-2 text-xs">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono font-medium">{m.key}</span>
                    <Badge variant="secondary" className="h-4 px-1 text-[10px] font-normal">{sourceLabel(m.source)}</Badge>
                    {m.global && <Badge variant="outline" className="h-4 px-1 text-[10px] font-normal">{t('workbench.memoryGlobal')}</Badge>}
                  </p>
                  <p className="wrap-break-word text-muted-foreground">{m.text}</p>
                </div>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('workbench.memoryDelete', { key: m.key })}
                  disabled={removeMemory.isPending}
                  onClick={() => removeMemory.mutate(m.key)}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            ))}
          </section>
          <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
            <Input
              value={key}
              onChange={e => setKey(e.target.value)}
              placeholder={t('workbench.memoryKeyPlaceholder')}
              aria-label={t('workbench.memoryKeyPlaceholder')}
              className="h-8 w-36 font-mono text-xs"
              maxLength={60}
            />
            <Input
              value={text}
              onChange={e => setText(e.target.value)}
              placeholder={t('workbench.memoryTextPlaceholder')}
              aria-label={t('workbench.memoryTextPlaceholder')}
              className="h-8 min-w-0 flex-1 text-xs"
              maxLength={500}
            />
            <Button type="submit" size="sm" disabled={!key.trim() || !text.trim() || add.isPending}>{t('workbench.memoryAdd')}</Button>
          </form>
          <section className="space-y-1.5">
            <h3 className="text-xs font-medium">{t('workbench.rulesTitle')}</h3>
            {rules.data && allRules.length === 0 && <p className="text-xs text-muted-foreground">{t('workbench.rulesEmpty')}</p>}
            <div className="flex flex-wrap gap-1.5">
              {allRules.map(({ prefix, global }) => (
                <span key={`${global ? 'g' : 'p'}:${prefix}`} className="inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[11px]">
                  {prefix}
                  {global && <span className="font-sans text-muted-foreground">{t('workbench.ruleEverywhere')}</span>}
                  <button
                    type="button"
                    aria-label={t('workbench.ruleDelete', { prefix })}
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() => removeRule.mutate({ prefix, global })}
                  >
                    <Trash2 className="size-3" />
                  </button>
                </span>
              ))}
            </div>
          </section>
        </div>
      </DialogPopup>
    </Dialog>
  )
}
