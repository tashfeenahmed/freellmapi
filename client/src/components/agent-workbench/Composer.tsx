import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowUp, FileText, Slash, Square } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { useI18n } from '@/i18n'
import type { ApiError } from '@/lib/api'
import { cn } from '@/lib/utils'

// The prompt box. Enter sends, Shift+Enter is a newline. While the agent works
// you can keep typing the next message; Send becomes Stop.
//
// `/` at the start opens the command list (compact, clear, init, continue,
// memory). `@` opens a file picker over the repository copy; the server
// attaches the files mentioned.

export type SlashCommand = 'compact' | 'clear' | 'init' | 'continue' | 'memory'

interface CommandSpec {
  name: SlashCommand
  /** Takes free text after the name. */
  arg?: boolean
  /** Only offered in sessions with a repository. */
  repoOnly?: boolean
}

const SLASH_COMMANDS: CommandSpec[] = [
  { name: 'compact', arg: true },
  { name: 'clear' },
  { name: 'init', repoOnly: true },
  { name: 'continue' },
  { name: 'memory' },
]

type Popup =
  | { kind: 'commands'; items: CommandSpec[] }
  | { kind: 'files'; items: string[]; start: number; query: string }

/** The `@query` being typed right before the caret, if any. */
function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret)
  const match = /(^|\s)@([\w./\\-]*)$/.exec(before)
  return match ? { start: caret - match[2].length - 1, query: match[2] } : null
}

export function Composer({
  busy,
  hasWorktree = true,
  onSend,
  onStop,
  onCommand,
  searchFiles,
}: {
  busy: boolean
  hasWorktree?: boolean
  onSend: (prompt: string) => Promise<void>
  onStop: () => Promise<void>
  onCommand?: (command: SlashCommand, arg: string) => Promise<void>
  searchFiles?: (query: string) => Promise<string[]>
}) {
  const { t } = useI18n()
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [popup, setPopup] = useState<Popup | null>(null)
  const [active, setActive] = useState(0)
  const area = useRef<HTMLTextAreaElement>(null)
  const searchSeq = useRef(0)

  const commands = SLASH_COMMANDS.filter(c => hasWorktree || !c.repoOnly)

  // Recompute the popup from the text and caret.
  const refreshPopup = (value: string, caret: number) => {
    if (onCommand && /^\/\w*$/.test(value.slice(0, caret)) && !value.slice(0, caret).includes(' ')) {
      const typed = value.slice(1, caret).toLowerCase()
      const items = commands.filter(c => c.name.startsWith(typed))
      setPopup(items.length ? { kind: 'commands', items } : null)
      setActive(0)
      return
    }
    const mention = hasWorktree && searchFiles ? mentionAt(value, caret) : null
    if (!mention) {
      setPopup(null)
      return
    }
    const seq = ++searchSeq.current
    void searchFiles!(mention.query).then(
      files => {
        if (seq !== searchSeq.current) return
        setPopup(files.length ? { kind: 'files', items: files.slice(0, 8), ...mention } : null)
        setActive(0)
      },
      () => { if (seq === searchSeq.current) setPopup(null) },
    )
  }

  useEffect(() => () => { searchSeq.current++ }, [])

  const runCommand = async (name: SlashCommand, arg: string) => {
    if (!onCommand) return
    setSending(true)
    setNote(null)
    try {
      await onCommand(name, arg)
      setText('')
    } catch (err) {
      setNote((err as ApiError).status === 409 ? t('workbench.promptBusy') : (err as Error).message)
    } finally {
      setSending(false)
    }
  }

  const send = async () => {
    const prompt = text.trim()
    if (!prompt || busy || sending) return
    const slash = /^\/(\w+)(?:\s+([\s\S]*))?$/.exec(prompt)
    if (slash && onCommand) {
      const spec = commands.find(c => c.name === slash[1].toLowerCase())
      if (!spec) {
        setNote(t('workbench.unknownCommand', { command: slash[1] }))
        return
      }
      await runCommand(spec.name, (slash[2] ?? '').trim())
      return
    }
    setSending(true)
    setNote(null)
    try {
      await onSend(prompt)
      setText('')
      setPopup(null)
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

  const pick = (index: number) => {
    if (!popup) return
    if (popup.kind === 'commands') {
      const spec = popup.items[index]
      setPopup(null)
      if (spec.arg) {
        setText(`/${spec.name} `)
        requestAnimationFrame(() => area.current?.focus())
      } else {
        void runCommand(spec.name, '')
      }
      return
    }
    const file = popup.items[index]
    const caret = area.current?.selectionStart ?? text.length
    const next = `${text.slice(0, popup.start)}@${file} ${text.slice(caret)}`
    setText(next)
    setPopup(null)
    const at = popup.start + file.length + 2
    requestAnimationFrame(() => {
      area.current?.focus()
      area.current?.setSelectionRange(at, at)
    })
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (popup && popup.items.length > 0) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const n = popup.items.length
        setActive(a => (a + (e.key === 'ArrowDown' ? 1 : n - 1)) % n)
        return
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault()
        pick(active)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setPopup(null)
        return
      }
    }
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
    e.preventDefault()
    void send()
  }

  const describe = (name: SlashCommand) => t(`workbench.command_${name}`)

  return (
    <div className="relative shrink-0 space-y-1.5 px-4 pt-1 pb-4">
      {note && <p role="status" className="text-xs text-muted-foreground">{note}</p>}
      {popup && (
        <ul
          role="listbox"
          aria-label={popup.kind === 'commands' ? t('workbench.commandsLabel') : t('workbench.filesLabel')}
          className="absolute inset-x-4 bottom-full z-10 mb-1 max-h-64 overflow-y-auto rounded-xl border bg-popover p-1 text-xs shadow-md"
        >
          {popup.items.map((item, i) => {
            const isCommand = popup.kind === 'commands'
            const label = isCommand ? `/${(item as CommandSpec).name}` : (item as string)
            return (
              <li
                key={label}
                role="option"
                aria-selected={i === active}
                onMouseDown={e => {
                  e.preventDefault()
                  pick(i)
                }}
                onMouseEnter={() => setActive(i)}
                className={cn('flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5', i === active && 'bg-muted')}
              >
                {isCommand
                  ? <Slash aria-hidden className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
                  : <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />}
                <span className="shrink-0 font-mono">{label}</span>
                {isCommand && <span className="min-w-0 truncate text-muted-foreground">{describe((item as CommandSpec).name)}</span>}
              </li>
            )
          })}
        </ul>
      )}
      <div className="flex items-end gap-2 rounded-xl border bg-card p-2 focus-within:border-ring">
        <Textarea
          ref={area}
          value={text}
          onChange={e => {
            setText(e.target.value)
            refreshPopup(e.target.value, e.target.selectionStart ?? e.target.value.length)
          }}
          onKeyDown={onKeyDown}
          onBlur={() => setPopup(null)}
          disabled={sending}
          rows={1}
          placeholder={hasWorktree ? t('workbench.composerPlaceholder') : t('workbench.chatComposerPlaceholder')}
          aria-label={t('workbench.composerLabel')}
          aria-autocomplete="list"
          aria-expanded={popup !== null}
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
      <p className="px-1 text-[10px] text-muted-foreground/70">
        {hasWorktree ? t('workbench.composerHints') : t('workbench.composerHintsChat')}
      </p>
    </div>
  )
}
