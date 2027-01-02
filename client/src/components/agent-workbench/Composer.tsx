import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowUp, Bell, BellOff, Clock, FileText, ImagePlus, ListChecks, Slash, Square, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { useI18n } from '@/i18n'
import type { ApiError } from '@/lib/api'
import type { CustomCommand } from '@/lib/agent-api'
import { cn } from '@/lib/utils'
import { expandCustomCommand } from './custom-commands'
import { imageFiles, imageToDataUrl, MAX_IMAGES, type QueuedPrompt } from './pasted-images'

// The prompt box. Enter sends, Shift+Enter is a newline. While the agent works
// you can keep typing: Enter queues the message and it is sent when the turn
// ends. Esc stops the agent; Shift+Tab switches plan mode; Up and Down at the
// start or end of the box walk through earlier prompts.
//
// `/` at the start opens the command list: the built-in commands and the
// project's own (.claude/commands, .agent/workflows, .freellmapi/commands).
// `@` opens a file picker over the session's folder; the server attaches the
// files mentioned.

export type SlashCommand =
  | 'compact' | 'clear' | 'init' | 'continue' | 'memory'
  | 'help' | 'review' | 'plan' | 'model' | 'export'

interface CommandSpec {
  name: SlashCommand
  /** Takes free text after the name. */
  arg?: boolean
  /** Only offered in sessions with a folder or repository. */
  repoOnly?: boolean
  /** Works while the agent is busy: it changes nothing the turn depends on. */
  anytime?: boolean
}

const SLASH_COMMANDS: CommandSpec[] = [
  { name: 'help', anytime: true },
  { name: 'plan', anytime: true },
  { name: 'review', arg: true, repoOnly: true },
  { name: 'compact', arg: true },
  { name: 'clear' },
  { name: 'init', repoOnly: true },
  { name: 'continue' },
  { name: 'memory', anytime: true },
  { name: 'model', arg: true, anytime: true },
  { name: 'export', anytime: true },
]

/** One row of the command list: a built-in or one of the project's commands. */
type CommandItem = { builtIn: CommandSpec } | { custom: CustomCommand }

const itemName = (item: CommandItem) => ('builtIn' in item ? item.builtIn.name : item.custom.name)

type Popup =
  | { kind: 'commands'; items: CommandItem[] }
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
  initialText = '',
  initialImages = [],
  history = [],
  customCommands = [],
  planMode = false,
  notify,
  onToggleNotify,
  queued = null,
  onQueue,
  onCancelQueue,
  onSend,
  onStop,
  onCommand,
  onTogglePlan,
  searchFiles,
}: {
  busy: boolean
  hasWorktree?: boolean
  /** Text to start with, such as a rewound prompt being edited. */
  initialText?: string
  /** Images to start with, from a rewound prompt. */
  initialImages?: string[]
  /** Earlier prompts, oldest first, for Up and Down. */
  history?: string[]
  customCommands?: CustomCommand[]
  planMode?: boolean
  /** Browser notifications when a turn needs you; undefined hides the toggle. */
  notify?: boolean
  onToggleNotify?: () => void
  /** A message waiting for the turn to end, owned by the conversation, which sends it. */
  queued?: QueuedPrompt | null
  onQueue?: (prompt: string, images: string[]) => void
  onCancelQueue?: () => void
  onSend: (prompt: string, images: string[]) => Promise<void>
  onStop: () => Promise<void>
  onCommand?: (command: SlashCommand, arg: string) => Promise<void>
  onTogglePlan?: () => void
  searchFiles?: (query: string) => Promise<string[]>
}) {
  const { t } = useI18n()
  const [text, setText] = useState(initialText)
  const [images, setImages] = useState<string[]>(initialImages.slice(0, MAX_IMAGES))
  const [dragging, setDragging] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const [sending, setSending] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [popup, setPopup] = useState<Popup | null>(null)
  const [active, setActive] = useState(0)
  // Position while walking through earlier prompts, and what was typed before.
  const [recall, setRecall] = useState<{ index: number; draft: string } | null>(null)
  const area = useRef<HTMLTextAreaElement>(null)
  const searchSeq = useRef(0)

  const builtIns = SLASH_COMMANDS.filter(c => hasWorktree || !c.repoOnly)
  const allCommands: CommandItem[] = [
    ...builtIns.map(builtIn => ({ builtIn })),
    ...(hasWorktree ? customCommands.filter(c => !builtIns.some(b => b.name === c.name)).map(custom => ({ custom })) : []),
  ]

  // Recompute the popup from the text and caret.
  const refreshPopup = (value: string, caret: number) => {
    if (onCommand && /^\/[\w-]*$/.test(value.slice(0, caret))) {
      const typed = value.slice(1, caret).toLowerCase()
      const items = allCommands.filter(c => itemName(c).startsWith(typed))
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

  const errorNote = (err: unknown) =>
    setNote((err as ApiError).status === 409 ? t('workbench.promptBusy') : (err as Error).message)

  const runCommand = async (name: SlashCommand, arg: string) => {
    if (!onCommand) return
    if (name === 'help') {
      setText('/')
      setPopup({ kind: 'commands', items: allCommands })
      setActive(0)
      requestAnimationFrame(() => area.current?.focus())
      return
    }
    setSending(true)
    setNote(null)
    try {
      await onCommand(name, arg)
      setText('')
    } catch (err) {
      errorNote(err)
    } finally {
      setSending(false)
    }
  }

  const deliver = async (prompt: string) => {
    setSending(true)
    setNote(null)
    try {
      await onSend(prompt, images)
      return true
    } catch (err) {
      errorNote(err)
      return false
    } finally {
      setSending(false)
    }
  }

  const send = async () => {
    const prompt = text.trim()
    if (!prompt || sending) return
    const slash = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(prompt)
    if (slash && onCommand) {
      const name = slash[1].toLowerCase()
      const arg = (slash[2] ?? '').trim()
      const builtIn = builtIns.find(c => c.name === name)
      const custom = hasWorktree ? customCommands.find(c => c.name === name) : undefined
      if (builtIn) {
        if (busy && !builtIn.anytime) {
          setNote(t('workbench.promptBusy'))
          return
        }
        await runCommand(builtIn.name, arg)
        return
      }
      if (!custom) {
        setNote(t('workbench.unknownCommand', { command: slash[1] }))
        return
      }
      return submit(expandCustomCommand(custom.body, arg))
    }
    return submit(prompt)
  }

  const submit = async (prompt: string) => {
    setRecall(null)
    setPopup(null)
    if (busy && onQueue) {
      onQueue(prompt, images)
      setText('')
      setImages([])
      return
    }
    if (await deliver(prompt)) {
      setText('')
      setImages([])
    }
  }

  const addImages = async (files: File[]) => {
    if (files.length === 0) return
    const room = MAX_IMAGES - images.length
    if (room <= 0 || files.length > room) setNote(t('workbench.imageLimit', { max: MAX_IMAGES }))
    if (room <= 0) return
    try {
      const urls = await Promise.all(files.slice(0, room).map(imageToDataUrl))
      setImages(current => [...current, ...urls].slice(0, MAX_IMAGES))
    } catch (err) {
      setNote((err as Error).message)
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
      const item = popup.items[index]
      setPopup(null)
      if ('custom' in item || item.builtIn.arg) {
        setText(`/${itemName(item)} `)
        requestAnimationFrame(() => area.current?.focus())
      } else if (busy && !item.builtIn.anytime) {
        setNote(t('workbench.promptBusy'))
      } else {
        void runCommand(item.builtIn.name, '')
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

  /** Up and Down through earlier prompts, back to what was being typed. */
  const walkHistory = (step: -1 | 1): boolean => {
    if (history.length === 0) return false
    const from = recall ? recall.index : history.length
    const to = from + step
    if (to < 0 || to > history.length) return false
    if (to === history.length) {
      setText(recall?.draft ?? '')
      setRecall(null)
    } else {
      setText(history[to])
      setRecall({ index: to, draft: recall?.draft ?? text })
    }
    return true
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
    if (e.key === 'Escape' && busy) {
      e.preventDefault()
      void stop()
      return
    }
    if (e.key === 'Tab' && e.shiftKey && onTogglePlan) {
      e.preventDefault()
      onTogglePlan()
      return
    }
    const el = e.currentTarget
    const atStart = el.selectionStart === 0 && el.selectionEnd === 0
    const atEnd = el.selectionStart === el.value.length && el.selectionEnd === el.value.length
    if (e.key === 'ArrowUp' && atStart && !e.shiftKey && walkHistory(-1)) {
      e.preventDefault()
      return
    }
    if (e.key === 'ArrowDown' && atEnd && recall && !e.shiftKey && walkHistory(1)) {
      e.preventDefault()
      return
    }
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
    e.preventDefault()
    void send()
  }

  const describe = (item: CommandItem) =>
    'builtIn' in item ? t(`workbench.command_${item.builtIn.name}`) : item.custom.description

  return (
    <div className="relative shrink-0 space-y-1.5 px-4 pt-1 pb-4">
      {note && <p role="status" className="text-xs text-muted-foreground">{note}</p>}
      {queued !== null && (
        <div data-queued className="flex items-start gap-2 rounded-lg border border-dashed px-2.5 py-1.5 text-xs text-muted-foreground">
          <Clock aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">
            <span className="text-foreground">{t('workbench.queuedLabel')}</span>{' '}
            <span className="line-clamp-2 whitespace-pre-wrap">{queued.prompt}</span>
            {queued.images.length > 0 && (
              <span className="block">{t('workbench.queuedImages', { count: queued.images.length })}</span>
            )}
          </span>
          <button
            type="button"
            onClick={onCancelQueue}
            aria-label={t('workbench.queuedCancel')}
            title={t('workbench.queuedCancel')}
            className="rounded p-0.5 hover:bg-muted hover:text-foreground"
          >
            <X aria-hidden className="size-3.5" />
          </button>
        </div>
      )}
      {popup && (
        <ul
          role="listbox"
          aria-label={popup.kind === 'commands' ? t('workbench.commandsLabel') : t('workbench.filesLabel')}
          className="absolute inset-x-4 bottom-full z-10 mb-1 max-h-64 overflow-y-auto rounded-xl border bg-popover p-1 text-xs shadow-md"
        >
          {popup.kind === 'commands'
            ? popup.items.map((item, i) => (
              <li
                key={`${'custom' in item ? 'c' : 'b'}-${itemName(item)}`}
                role="option"
                aria-selected={i === active}
                onMouseDown={e => {
                  e.preventDefault()
                  pick(i)
                }}
                onMouseEnter={() => setActive(i)}
                className={cn('flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5', i === active && 'bg-muted')}
              >
                <Slash aria-hidden className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
                <span className="shrink-0 font-mono">/{itemName(item)}</span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">{describe(item)}</span>
                {'custom' in item && (
                  <span className="shrink-0 text-[10px] text-muted-foreground/70" title={item.custom.source}>
                    {t('workbench.projectCommand')}
                  </span>
                )}
              </li>
            ))
            : popup.items.map((file, i) => (
              <li
                key={file}
                role="option"
                aria-selected={i === active}
                onMouseDown={e => {
                  e.preventDefault()
                  pick(i)
                }}
                onMouseEnter={() => setActive(i)}
                className={cn('flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5', i === active && 'bg-muted')}
              >
                <FileText aria-hidden className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
                <span className="shrink-0 font-mono">{file}</span>
              </li>
            ))}
        </ul>
      )}
      <div
        className={cn(
          'rounded-xl border bg-card p-2 focus-within:border-ring',
          planMode && 'border-dashed',
          dragging && 'border-foreground/50 bg-muted/40',
        )}
        onDragOver={e => {
          if (![...e.dataTransfer.types].includes('Files')) return
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={e => {
          const files = imageFiles(e.dataTransfer)
          setDragging(false)
          if (files.length === 0) return
          e.preventDefault()
          void addImages(files)
        }}
      >
        {images.length > 0 && (
          <ul aria-label={t('workbench.attachedImages')} className="mb-1.5 flex flex-wrap gap-1.5 px-1">
            {images.map((src, i) => (
              <li key={`${i}-${src.length}`} data-image className="group relative">
                <img src={src} alt={t('workbench.imageAlt', { n: i + 1 })} className="size-14 rounded-md border object-cover" />
                <button
                  type="button"
                  onClick={() => setImages(current => current.filter((_, j) => j !== i))}
                  aria-label={t('workbench.removeImage', { n: i + 1 })}
                  title={t('workbench.removeImage', { n: i + 1 })}
                  className="absolute -top-1.5 -right-1.5 rounded-full border bg-background p-0.5 text-muted-foreground shadow-sm hover:text-foreground"
                >
                  <X aria-hidden className="size-3" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="flex items-end gap-2">
        <input
          ref={fileInput}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          multiple
          hidden
          onChange={e => {
            void addImages(imageFiles(e.target))
            e.target.value = ''
          }}
        />
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          onClick={() => fileInput.current?.click()}
          disabled={sending || images.length >= MAX_IMAGES}
          aria-label={t('workbench.attachImage')}
          title={t('workbench.attachImage')}
          className="text-muted-foreground"
        >
          <ImagePlus aria-hidden />
        </Button>
        <Textarea
          ref={area}
          value={text}
          onChange={e => {
            setText(e.target.value)
            setRecall(null)
            refreshPopup(e.target.value, e.target.selectionStart ?? e.target.value.length)
          }}
          onKeyDown={onKeyDown}
          onPaste={e => {
            const files = imageFiles(e.clipboardData)
            if (files.length === 0) return
            // Pasted text stays text; only image data becomes an attachment.
            e.preventDefault()
            void addImages(files)
          }}
          onBlur={() => setPopup(null)}
          disabled={sending}
          rows={1}
          placeholder={
            planMode
              ? t('workbench.planComposerPlaceholder')
              : busy
                ? t('workbench.queueComposerPlaceholder')
                : hasWorktree ? t('workbench.composerPlaceholder') : t('workbench.chatComposerPlaceholder')
          }
          aria-label={t('workbench.composerLabel')}
          aria-autocomplete="list"
          aria-expanded={popup !== null}
          className="max-h-48 min-h-9 resize-none border-0 bg-transparent px-1.5 py-1.5 shadow-none focus-visible:ring-0 disabled:bg-transparent dark:bg-transparent dark:disabled:bg-transparent"
        />
        {busy && !text.trim() ? (
          <Button size="sm" variant="outline" disabled={stopping} onClick={() => void stop()} title={t('workbench.stopHint')}>
            <Square aria-hidden />
            {t('workbench.stop')}
          </Button>
        ) : (
          <Button
            size="icon-sm"
            disabled={!text.trim() || sending}
            onClick={() => void send()}
            aria-label={busy ? t('workbench.queueSend') : t('workbench.send')}
            title={busy ? t('workbench.queueSend') : undefined}
          >
            <ArrowUp />
          </Button>
        )}
        </div>
      </div>
      <div className="flex items-center gap-2 px-1 text-[10px] text-muted-foreground/70">
        {hasWorktree && onTogglePlan && (
          <button
            type="button"
            onClick={onTogglePlan}
            aria-pressed={planMode}
            title={t('workbench.planModeHint')}
            className={cn(
              'inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 transition-colors hover:text-foreground',
              planMode ? 'border-foreground/40 text-foreground' : 'border-transparent',
            )}
          >
            <ListChecks aria-hidden className="size-3" />
            {planMode ? t('workbench.planModeOn') : t('workbench.planModeOff')}
          </button>
        )}
        <span className="min-w-0 flex-1 truncate">{hasWorktree ? t('workbench.composerHints') : t('workbench.composerHintsChat')}</span>
        {notify !== undefined && onToggleNotify && (
          <button
            type="button"
            onClick={onToggleNotify}
            aria-pressed={notify}
            aria-label={notify ? t('workbench.notifyOn') : t('workbench.notifyOff')}
            title={notify ? t('workbench.notifyOn') : t('workbench.notifyOff')}
            className="shrink-0 rounded p-0.5 transition-colors hover:text-foreground"
          >
            {notify ? <Bell aria-hidden className="size-3" /> : <BellOff aria-hidden className="size-3" />}
          </button>
        )}
      </div>
    </div>
  )
}
