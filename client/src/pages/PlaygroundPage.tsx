import { useState, useRef, useEffect, useMemo, useCallback, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, CircleAlert, FileText, Globe, X } from 'lucide-react'
import { apiFetch, type ApiError } from '@/lib/api'
import { buildModelOptions } from '@/lib/model-groups'
import type { Chain } from '@/components/chain-manager'
import { Markdown } from '@/components/markdown'
import { ArtifactHostContext } from '@/lib/artifact-host'
import { ArtifactPanel, ARTIFACT_PANEL_TRANSITION_MS } from '@/components/playground/artifact-panel'
import { ARTIFACT_WIDTH_STORAGE_KEY, clampArtifactWidth, readArtifactWidth } from '@/lib/artifact-panel-size'
import { extractArtifacts, type Artifact, type ArtifactKind } from '@/lib/artifacts'
import { CopyButton } from '@/components/copy-button'
import { PausedKeysBanner } from '@/components/paused-keys-banner'
import { toast } from '@/lib/toast'
import {
  ACCEPT_ATTRIBUTE,
  AttachmentError,
  MAX_ATTACHMENTS,
  MAX_IMAGE_BYTES,
  MAX_TEXT_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
  attachedTextBytes,
  attachmentImages,
  classifyFile,
  composeText,
  dataUrlBytes,
  formatBytes,
  readImageAttachment,
  readTextAttachment,
  toMessageContent,
  type Attachment,
} from '@/lib/attachments'
import { readChatStream } from '@/lib/playground-stream'
import { rememberStoredImages, resolveImagesForRequest } from '@/lib/playground-attachments'
import { ChatImage } from '@/components/playground/chat-image'
import { copyText } from '@/lib/clipboard'
import {
  formatPayloadSize,
  measureRequestBody,
  payloadStatus,
  serializedBytes,
} from '@/lib/payload-size'
import { ConversationSidebar } from '@/components/playground/conversation-sidebar'
import { SettingsRail } from '@/components/playground/settings-rail'
import { LiquidComposer } from '@/components/playground/liquid-composer'
import { SearchSources } from '@/components/playground/search-sources'
import { searchContextMessage, searchProviderName, searchReadinessHint, type SearchResult } from '@/lib/search'
import { useSearchReadiness } from '@/hooks/use-search-readiness'
import { ModelMakerIcon } from '@/components/model-maker-icon'
import { composerHasContent } from '@/lib/composer-geometry'
import {
  DICTATION_AUTO,
  DICTATION_MODEL_STORAGE_KEY,
  appendDictation,
  hasTranscription,
  resolveDictationModel,
  transcriptionOptions,
  type TranscriptionModelRow,
} from '@/lib/transcription'
import {
  readSampling,
  samplingRequestParams,
  writeSampling,
  type SamplingSettings,
} from '@/lib/playground-sampling'
import {
  readReasoningPrefs,
  reasoningControlFor,
  reasoningRequestParams,
  resolveReasoning,
  setReasoningChoice,
  writeReasoningPrefs,
  type ReasoningChoice,
  type ReasoningControl,
  type ReasoningPrefs,
} from '@/lib/playground-reasoning'
import {
  SIDEBAR_OPEN_KEY,
  autoTitle,
  createConversation,
  deleteConversation,
  fusionReply,
  getConversation,
  listConversations,
  readActiveConversationId,
  requestHistory,
  toStoredMessages,
  updateConversation,
  writeActiveConversationId,
  type ChatMessage,
  type WebSearchMeta,
  type ConversationSummary,
  type FusionPanelEntry,
} from '@/lib/playground-conversations'
import { useI18n } from '@/i18n'

interface FallbackEntry {
  modelDbId: number
  priority: number
  enabled: boolean
  platform: string
  modelId: string
  canonicalId?: string
  displayName: string
  sizeLabel: string
  intelligenceRank: number
  supportsVision: boolean
  /** Reasoning knobs this row is known to honor; absent when none (#2028). */
  reasoning?: ReasoningControl
  keyCount: number
}

// ChatMessage / FusionPanelEntry now live in lib/playground-conversations.ts:
// the transcript is persisted, so its shape is shared with the storage layer
// rather than owned by this component.

// Render a fusion panel/judge entry as "platform/model", but avoid doubling
// the provider when the model id already carries it (e.g. openrouter/owl-alpha,
// groq/compound) — those would otherwise read "openrouter/openrouter/owl-alpha".
function fusionRouteLabel(p: { platform: string; model: string }): string {
  return p.model.startsWith(`${p.platform}/`) ? p.model : `${p.platform}/${p.model}`
}

// Smooth show/hide for the Playground's tucked-away detail (thinking, web
// sources, the fusion panel). The content stays mounted and the row animates
// from 0fr to 1fr, so it opens to its natural height without measuring;
// `inert` keeps a closed panel's links out of the tab order.
function Collapse({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div
      data-open={open}
      className="grid transition-[grid-template-rows,opacity] duration-300 ease-out motion-reduce:transition-none data-[open=false]:opacity-0"
      style={{ gridTemplateRows: open ? '1fr' : '0fr' }}
      inert={!open}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  )
}

// Collapsible, minimal-font trace shown OUTSIDE the main answer bubble: each
// panel model's raw answer as it streamed in, plus the judge that synthesized
// the final answer. Default-open so you can watch it work; collapse to tuck away.
function FusionTrace({ panel, judge, streaming, answerStarted }: {
  panel: FusionPanelEntry[]
  judge?: { platform: string; model: string } | null
  streaming?: boolean
  answerStarted?: boolean
}) {
  const { t } = useI18n()
  // Open while the panel streams in so you can watch it work; auto-collapse the
  // moment the final answer STARTS streaming (first token in the bubble), so it
  // tucks away as the answer takes over — unless the user manually toggled it.
  const [open, setOpen] = useState(true)
  const touched = useRef(false)
  useEffect(() => {
    if (answerStarted && !touched.current) setOpen(false)
  }, [answerStarted])
  return (
    <div className="w-full text-[10px] leading-snug text-muted-foreground/80">
      <button
        type="button"
        onClick={() => { touched.current = true; setOpen(o => !o) }}
        className="inline-flex items-center gap-1 font-mono hover:text-foreground transition-colors"
      >
        <ChevronRight className={`size-3 transition-transform ${open ? 'rotate-90' : ''}`} />
        {t('playground.fusionTrace', { count: panel.length })}{streaming ? ' …' : ''}
      </button>
      <Collapse open={open}>
        <div className="mt-1 space-y-2 border-l border-border/60 pl-2.5">
          {panel.map((p, i) => (
            <div key={i} className="space-y-0.5">
              <span className="font-mono font-medium">{fusionRouteLabel(p)}</span>
              {p.status === 'failed'
                ? <span className="ml-1.5 text-amber-600 dark:text-amber-400">{t('playground.fusionFailed')}{p.error ? `: ${p.error}` : ''}</span>
                : p.content
                  ? <div className="whitespace-pre-wrap opacity-80">{p.content}</div>
                  : <span className="ml-1.5 opacity-60">…</span>}
            </div>
          ))}
          {judge && (
            <div className="pt-1.5 border-t border-border/60">
              <span className="font-mono font-medium">{fusionRouteLabel(judge)}</span>
              <span className="ml-1.5 opacity-70">{t('playground.fusionJudgeSynth')}</span>
            </div>
          )}
        </div>
      </Collapse>
    </div>
  )
}

// Thinking tokens, shown INSIDE the assistant bubble above the answer. Same
// visual language as FusionTrace (minimal font, muted, hanging rule, chevron
// toggle) and the same behaviour: open while it streams so you can watch the
// model work, auto-collapsing once the answer itself starts.
function ReplyTrace({ reasoning, search, answerStarted }: {
  reasoning?: string
  search?: WebSearchMeta
  answerStarted?: boolean
}) {
  const { t } = useI18n()
  // Thinking opens while it streams and tucks away once the answer starts.
  // Web sources never open on their own: they are there for the curious, so a
  // searched reply with no thinking starts closed.
  const [open, setOpen] = useState(() => !!reasoning && !answerStarted)
  const touched = useRef(false)
  useEffect(() => {
    if (answerStarted && !touched.current) setOpen(false)
  }, [answerStarted])
  useEffect(() => {
    if (reasoning && !answerStarted && !touched.current) setOpen(true)
  }, [reasoning, answerStarted])
  const sourceCount = search?.sources.length ?? 0
  return (
    <div className="mb-2 text-muted-foreground/80">
      <button
        type="button"
        onClick={() => { touched.current = true; setOpen(o => !o) }}
        aria-expanded={open}
        className="inline-flex items-center gap-1 font-mono text-[10px] leading-snug hover:text-foreground transition-colors"
      >
        <ChevronRight className={`size-3 transition-transform duration-300 ${open ? 'rotate-90' : ''}`} />
        {open ? t('common.hide') : t('common.show')}
        {sourceCount > 0 && (
          <span className="inline-flex items-center gap-1 opacity-80">
            · <Globe className="size-2.5" /> {t('search.traceSources', { count: sourceCount })}
          </span>
        )}
      </button>
      <Collapse open={open}>
        {search && sourceCount > 0 && <SearchSources search={search} />}
        {reasoning && (
          // Same type as the answer beneath it, size and leading, only quieter.
          <div className="mt-1 whitespace-pre-wrap border-l border-border/60 pl-2.5 text-sm leading-relaxed text-muted-foreground">
            {reasoning}
          </div>
        )}
      </Collapse>
    </div>
  )
}

// How close to the bottom of the transcript still counts as "reading the live
// answer", in pixels. Slack is needed either way — sub-pixel scroll positions
// mean an exact comparison never matches — and a couple of lines' worth of it
// keeps the follow from dropping out on a stray trackpad nudge.
const SCROLL_FOLLOW_SLACK = 40

/** localStorage key holding whether the right-hand settings rail is expanded. */
const SETTINGS_OPEN_KEY = 'playground.settingsOpen'

// Both rails plus the chat need room the small breakpoints do not have: three
// columns on a phone leave the transcript a sliver. So below lg a visit starts
// with the rails collapsed to their strips whatever a desktop session
// remembered — the toggles still work, the remembered choice just isn't
// restored until there is width for it.
function initialRailOpen(key: string): boolean {
  if (typeof window === 'undefined') return true
  if (!window.matchMedia('(min-width: 1024px)').matches) return false
  return localStorage.getItem(key) !== 'false'
}

function systemDictationHintKey(models: TranscriptionModelRow[] | undefined) {
  const desktop = window as Window & { __FREEAPI_DESKTOP__?: boolean; __FREEAPI_PLATFORM__?: string }
  // Wait for the catalog. A keyed provider with disabled models still uses the model setup flow.
  if (!desktop.__FREEAPI_DESKTOP__ || !models || models.some(m => m.modality === 'transcription' && m.keyCount > 0)) return
  if (desktop.__FREEAPI_PLATFORM__ === 'darwin') return 'playground.dictationMacShortcut'
  if (desktop.__FREEAPI_PLATFORM__ === 'win32') return 'playground.dictationWindowsShortcut'
}

export default function PlaygroundPage() {
  const { t } = useI18n()
  const [messages, setMessages] = useState<ChatMessage[]>([])
  // Optional system prompt for this Playground session. Client-side only:
  // when set, it's prepended as a `system` message to the request. Persisted
  // to localStorage so it survives reloads.
  const [systemPrompt, setSystemPrompt] = useState<string>(
    () => localStorage.getItem('playground.systemPrompt') ?? '',
  )
  const updateSystemPrompt = (v: string) => {
    setSystemPrompt(v)
    localStorage.setItem('playground.systemPrompt', v)
  }
  // Sampling knobs (temperature / top_p / max_tokens), edited in the settings
  // rail. Every one is opt-in, so an untouched rail composes exactly the
  // request the Playground sent before they existed. Remembered in
  // localStorage, NOT on the conversation row — these are how YOU like to
  // drive the Playground, not part of a saved transcript.
  const [sampling, setSampling] = useState<SamplingSettings>(() => readSampling())
  const updateSampling = (next: SamplingSettings) => {
    setSampling(next)
    writeSampling(next)
  }
  // Reasoning effort and thinking budget, remembered per model (#2028) in
  // localStorage like the sampling knobs, keyed by the picker value.
  const [reasoningPrefs, setReasoningPrefs] = useState<ReasoningPrefs>(() => readReasoningPrefs())
  // "Search the web" (#1174): look the question up with POST /v1/search first
  // and hand the model numbered sources to cite. A preference like the
  // sampling knobs, so it is remembered here rather than per conversation.
  const [webSearch, setWebSearch] = useState<boolean>(
    () => localStorage.getItem('playground.webSearch') === '1',
  )
  const updateWebSearch = (enabled: boolean) => {
    setWebSearch(enabled)
    localStorage.setItem('playground.webSearch', enabled ? '1' : '0')
  }
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [selectedModel, setSelectedModel] = useState<string>(
    () => localStorage.getItem('playground.model') ?? 'auto',
  )
  // Files staged for the NEXT message: images already downscaled to a data URI,
  // text-like files already decoded. Cleared on send. (#325)
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [dragging, setDragging] = useState(false)
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const transcriptRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  // Whether the transcript should keep itself pinned to the bottom. Every model
  // streams now, so a message can grow for a minute straight — scrolling up to
  // re-read something must not be undone by the next token.
  const followRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  // Cancels the in-flight completion when the user clears the chat, sends
  // again, or navigates away mid-stream.
  const abortRef = useRef<AbortController | null>(null)

  // ---- Saved conversations -------------------------------------------------
  // The transcript lives on the server now. `conversationId` is the row this
  // page is writing to; null means "nothing sent yet", and no row exists until
  // the first message — a fresh visit still opens on an empty transcript.
  const queryClient = useQueryClient()
  const [conversationId, setConversationId] = useState<number | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => initialRailOpen(SIDEBAR_OPEN_KEY))
  const [settingsOpen, setSettingsOpen] = useState<boolean>(() => initialRailOpen(SETTINGS_OPEN_KEY))
  // Mirrors of state the async save paths read AFTER their closure was made:
  // a stream that started before the row existed still has to save into it.
  const conversationIdRef = useRef<number | null>(null)
  const titleRef = useRef('')
  // Memoised create, so two saves racing at the start of a conversation (a
  // fast first answer and a quick second question) cannot mint two rows.
  const createRef = useRef<Promise<number | null> | null>(null)
  // Bumped every time the transcript on screen is replaced — a switch, a new
  // conversation, a clear. A save reports on the transcript it was saving, so
  // a rejection that lands after the switch must not raise (or clear) the
  // banner over whatever is on screen by then.
  const conversationGenerationRef = useRef(0)

  const { data: conversations = [] } = useQuery<ConversationSummary[]>({
    queryKey: ['playground-conversations'],
    queryFn: listConversations,
  })
  const refreshConversations = () => {
    queryClient.invalidateQueries({ queryKey: ['playground-conversations'] })
  }

  const { data: keyData } = useQuery<{ apiKey: string }>({
    queryKey: ['unified-key'],
    queryFn: () => apiFetch('/api/settings/api-key'),
  })

  // The ceilings THIS server enforces, so the composer measures against the
  // real limit rather than a copy of the default. An older server without the
  // endpoint (or a failed fetch) leaves them undefined, which every consumer
  // below reads as "unknown" and fails open — the server still enforces them.
  const { data: limits } = useQuery<{ requestBodyLimitBytes: number; conversationMaxBytes: number }>({
    queryKey: ['server-limits'],
    queryFn: () => apiFetch('/api/settings/limits'),
    retry: false,
    staleTime: Infinity,
  })
  const requestBodyLimitBytes = limits?.requestBodyLimitBytes ?? null

  // Set when a save was REFUSED or failed, and cleared only by a save that
  // succeeds. The transcript on screen is never touched: a conversation that
  // cannot be stored is still a conversation, and silently dropping the save
  // (the old behaviour) lost it on the next reload with nothing said.
  const [saveError, setSaveError] = useState<{ tooLarge: boolean; reason: string } | null>(null)

  // Speech-to-text for the composer's mic: which transcription models can
  // route right now, and which one the user asked for (Auto by default,
  // remembered in localStorage like the chat model).
  const { data: mediaData } = useQuery<{ models: TranscriptionModelRow[] }>({
    queryKey: ['media'],
    queryFn: () => apiFetch('/api/media'),
  })
  const mediaModels = mediaData?.models ?? []

  const searchReadiness = useSearchReadiness()
  const usableEngines = searchReadiness.readyEngines
  const webSearchAvailable = searchReadiness.available
  const webSearchUnavailableHint = searchReadinessHint(searchReadiness.data, searchReadiness.failed, searchReadiness.loading, t)
  const webSearchOn = webSearch && webSearchAvailable
  const transcriptionAvailable = hasTranscription(mediaModels)
  const shortcutHintKey = systemDictationHintKey(mediaData?.models)
  const dictationUnavailableHint = transcriptionAvailable ? undefined : t(shortcutHintKey ?? 'playground.dictationUnavailable')
  const [dictationChoice, setDictationChoice] = useState<string>(
    () => localStorage.getItem(DICTATION_MODEL_STORAGE_KEY) ?? DICTATION_AUTO,
  )
  const pickDictationModel = (v: string) => {
    setDictationChoice(v)
    localStorage.setItem(DICTATION_MODEL_STORAGE_KEY, v)
  }
  const dictationOptions = transcriptionOptions(mediaModels, t('playground.autoModel'))
  const dictationModel = resolveDictationModel(dictationChoice, mediaModels)

  // Artifacts (#playground): runnable code in a reply (HTML, SVG) opens in a
  // side panel with a sandboxed preview next to the source. A card in the
  // reply opens it by hand; a reply that finishes with an artifact opens its
  // first one on its own, once, like the Artifacts pattern users know.
  const [artifact, setArtifact] = useState<Artifact | null>(null)
  // `artifactOpen` drives the slide; the artifact itself stays mounted through
  // the exit animation and is dropped once it has finished.
  const [artifactOpen, setArtifactOpen] = useState(false)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [artifactWidth, setArtifactWidth] = useState<number>(
    () => readArtifactWidth(localStorage.getItem(ARTIFACT_WIDTH_STORAGE_KEY), window.innerWidth),
  )
  const commitArtifactWidth = (w: number) => {
    const next = clampArtifactWidth(w, window.innerWidth)
    setArtifactWidth(next)
    localStorage.setItem(ARTIFACT_WIDTH_STORAGE_KEY, String(next))
  }
  const showArtifact = (a: Artifact) => {
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null }
    setArtifact(a)
    setArtifactOpen(true)
  }
  const closeArtifact = () => {
    setArtifactOpen(false)
    if (closeTimer.current) clearTimeout(closeTimer.current)
    closeTimer.current = setTimeout(() => { setArtifact(null); closeTimer.current = null }, ARTIFACT_PANEL_TRANSITION_MS)
  }
  useEffect(() => () => { if (closeTimer.current) clearTimeout(closeTimer.current) }, [])
  const openArtifact = useCallback((kind: ArtifactKind, language: string, code: string) => {
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null }
    setArtifact({
      id: `manual:${code.length}:${code.slice(0, 40)}`,
      kind,
      language,
      code,
      title: /<title[^>]*>([^<]{1,120})<\/title>/i.exec(code)?.[1]?.trim() ?? null,
      filename: kind === 'svg' ? 'artifact.svg' : 'artifact.html',
    })
    setArtifactOpen(true)
  }, [])
  const artifactHost = useMemo(() => ({ open: openArtifact, activeCode: artifact?.code ?? null }), [openArtifact, artifact?.code])
  // Auto-open only for a reply that just finished HERE — not for every old
  // conversation that happens to contain one, which would pop the panel on
  // each visit. `loading` going true→false marks the reply's completion.
  const wasLoadingRef = useRef(false)
  useEffect(() => {
    if (loading) { wasLoadingRef.current = true; return }
    if (!wasLoadingRef.current) return
    wasLoadingRef.current = false
    const idx = messages.length - 1
    const last = messages[idx]
    if (!last || last.role !== 'assistant' || last.isError) return
    const found = extractArtifacts(last.content, idx)
    if (found.length === 0) return
    // Deferred a tick: the open is a consequence of the reply landing, not
    // part of rendering it, and it must not cascade into this commit.
    const timer = setTimeout(() => showArtifact(found[0]), 0)
    return () => clearTimeout(timer)
  }, [loading, messages])

  const { data: fallbackEntries = [] } = useQuery<FallbackEntry[]>({
    queryKey: ['fallback'],
    queryFn: () => apiFetch('/api/fallback'),
  })

  // Named fallback chains (#1021). Every custom chain is served as an
  // `auto:<name>` model — /v1/models lists them and the send path already
  // routes them — but the picker only ever offered 'auto', so the one place
  // you could try a chain you had just built was a curl command. The id is
  // derived exactly as the server derives it (routes/proxy.ts).
  const { data: chains = [] } = useQuery<Chain[]>({
    queryKey: ['profiles'],
    queryFn: () => apiFetch('/api/profiles'),
  })
  const chainOptions = chains
    .filter(c => c.type === 'custom')
    .map(c => ({
      value: `auto:${c.name.toLowerCase()}`,
      label: c.emoji ? `${c.emoji} ${c.name}` : c.name,
      sub: `auto:${c.name.toLowerCase()}`,
      isNew: false,
      platforms: [] as string[],
    }))

  // Unification is always on now (the on/off toggle was removed), so the picker
  // always collapses a model's providers into one option.
  const unifyOn = true

  const availableModels = fallbackEntries.filter(e => e.keyCount > 0 && e.enabled)
  // Collapse the same model from multiple providers into one option (value =
  // canonical id, which the proxy resolves to the whole group).
  const modelOptions = buildModelOptions(availableModels, unifyOn)

  // What the picked option is known to honor (null for Auto, Fusion, chains
  // and every model the server lists without `reasoning`), and the choice the
  // rail shows and the next request sends.
  const reasoningControl = reasoningControlFor(selectedModel, availableModels)
  const reasoningChoice = resolveReasoning(reasoningPrefs, selectedModel, reasoningControl)
  const updateReasoning = (next: ReasoningChoice) => {
    const prefs = setReasoningChoice(reasoningPrefs, selectedModel, next)
    setReasoningPrefs(prefs)
    writeReasoningPrefs(prefs)
  }

  // Picker values that can accept images. A unified option counts as vision-
  // capable when ANY of its providers is, because routing picks a vision member
  // for image requests. Auto/Fusion are never flagged: the server picks the
  // model there (and hard-fails with a clear error if none can see).
  const visionValues = new Set(
    availableModels.filter(e => e.supportsVision).map(e => e.canonicalId ?? e.modelId),
  )
  const pendingImages = attachmentImages(attachments)
  // A chain (`auto:<name>`) is as server-picked as plain auto: the router
  // chooses a vision-capable member for an image request, so the hint would be
  // guesswork about a model that has not been picked yet.
  const modelBlindToImages = pendingImages.length > 0
    && selectedModel !== 'auto' && selectedModel !== 'fusion'
    && !selectedModel.startsWith('auto:')
    && !visionValues.has(selectedModel)

  // Follow the stream only while the reader is parked at the bottom. Judging
  // by direction (rather than position alone) keeps our own smooth-scroll
  // animation — which always travels downwards — from being mistaken for the
  // user taking over, whatever they used to scroll: wheel, keys, or the bar.
  useEffect(() => {
    const el = transcriptRef.current
    if (!el) return
    lastScrollTopRef.current = el.scrollTop
    const onScroll = () => {
      const top = el.scrollTop
      const movedUp = top < lastScrollTopRef.current - 1
      lastScrollTopRef.current = top
      if (el.scrollHeight - top - el.clientHeight <= SCROLL_FOLLOW_SLACK) followRef.current = true
      else if (movedUp) followRef.current = false
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [])

  useEffect(() => {
    if (followRef.current) messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  // A stream left running after the page goes away would keep calling
  // setMessages on an unmounted tree (and hold the socket open).
  useEffect(() => () => abortRef.current?.abort(), [])

  // While a save is failing, the transcript lives only in this tab: a reload
  // loses it for good. Browsers show their own generic wording here (the
  // string is ignored), so the banner carries the explanation and this is just
  // the stop sign. Registered only while there is something to lose, so a
  // normally-saving conversation never interrupts a reload.
  useEffect(() => {
    if (saveError === null) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [saveError])

  // Adopt a conversation the server just handed back as the one this page is
  // writing to, and remember it for the next reload.
  const adoptConversation = (id: number, title: string) => {
    conversationIdRef.current = id
    titleRef.current = title
    setConversationId(id)
    writeActiveConversationId(id)
  }

  // A refused or failed save, turned into the banner's content. Supersedes the
  // toast #2408 raised here: a toast is gone in four seconds, while the thing
  // it reports — a transcript that exists only in this tab — lasts until the
  // page is left. The server's
  // own message is shown verbatim: it already names the actual size and the
  // actual cap ("Conversation is too large to save (3104 KB; the limit is
  // 2048 KB)"), which beats anything this page could restate — and it stays
  // correct if the cap ever moves.
  const noteSaveFailure = (err: unknown) => {
    const apiError = err as ApiError | undefined
    setSaveError({
      tooLarge: apiError?.code === 'conversation_too_large',
      reason: apiError?.message || t('common.unknownError'),
    })
  }

  // The id to save into, creating the row on the first message. Returns null
  // when the create failed — saving is best-effort, never something that costs
  // you the answer on screen.
  const conversationIdFor = (msgs: ChatMessage[]): Promise<number | null> => {
    if (conversationIdRef.current !== null) return Promise.resolve(conversationIdRef.current)
    if (!createRef.current) {
      const generation = conversationGenerationRef.current
      const pending: Promise<number | null> = createConversation({
        title: autoTitle(msgs),
        messages: toStoredMessages(msgs),
        model: selectedModel,
        systemPrompt: systemPrompt.trim() || null,
      })
        .then(created => {
          rememberStoredImages(msgs, created.messages)
          // Adopt only if the page is still on the chat this create was for.
          // "New chat" or opening another conversation clears createRef, and a
          // late answer must not pull the user back to the one they left. The
          // id is still returned, so saves already bound to it land there.
          if (createRef.current === pending) adoptConversation(created.id, created.title)
          refreshConversations()
          return created.id
        })
        .catch(err => {
          // Let the next completed exchange try again rather than wedging the
          // page on one bad request.
          // Only if nothing newer took the slot: "new chat" clears it, and a
          // late failure must not wipe a create the user has since started.
          if (createRef.current === pending) createRef.current = null
          console.error('[playground] could not create the conversation', err)
          if (conversationGenerationRef.current === generation) noteSaveFailure(err)
          return null
        })
      createRef.current = pending
    }
    return createRef.current
  }

  // Save the whole conversation — transcript, title, model, system prompt — in
  // one PUT. Called when a response FINISHES (never per delta) and on
  // rename/clear. A failure raises the banner: the transcript on screen stays,
  // and the next exchange tries the save again.
  //
  // `target` is the row a send was bound to when it STARTED. A reply always
  // saves there, never into whatever conversation is open by the time it lands.
  const persistConversation = async (msgs: ChatMessage[], target?: Promise<number | null>) => {
    // Captured before the first await: everything below reports on THIS
    // transcript, which the user may have navigated away from by the time the
    // server answers.
    const generation = conversationGenerationRef.current
    const id = await (target ?? conversationIdFor(msgs))
    if (id === null) return
    try {
      const saved = await updateConversation(id, {
        // Auto-title once, from the opening question; a rename makes the title
        // non-empty for good, so it is never recomputed over.
        title: titleRef.current || autoTitle(msgs),
        messages: toStoredMessages(msgs),
        model: selectedModel,
        systemPrompt: systemPrompt.trim() || null,
      })
      // The server now stores this turn's images; later saves send references.
      rememberStoredImages(msgs, saved.messages)
      if (conversationIdRef.current === id) titleRef.current = saved.title
      // Only a save that actually landed clears the banner, so the page never
      // implies a conversation is stored when the last write was refused.
      if (conversationGenerationRef.current === generation) setSaveError(null)
      refreshConversations()
    } catch (err) {
      console.error('[playground] could not save the conversation', err)
      if (conversationGenerationRef.current === generation) noteSaveFailure(err)
    }
  }

  // Drop everything tied to the current conversation. Shared by "new
  // conversation", "clear", and a stored id that no longer exists.
  const resetConversationState = () => {
    abortRef.current?.abort()
    abortRef.current = null
    conversationIdRef.current = null
    titleRef.current = ''
    createRef.current = null
    setConversationId(null)
    writeActiveConversationId(null)
    setMessages([])
    setAttachments([])
    setSaveError(null)
    conversationGenerationRef.current += 1
    followRef.current = true
  }

  /**
   * Gate for anything that replaces the on-screen transcript. A conversation
   * whose last save was refused exists ONLY in this tab, and the flush on the
   * way out will be refused for the same reason — so leaving really does
   * discard it. Ask first instead of losing it to a sidebar click.
   */
  const confirmDiscardUnsaved = (): boolean =>
    saveError === null || window.confirm(t('playground.notSavedDiscardConfirm'))

  // Save whatever is on screen before it goes away — leaving a conversation
  // mid-stream should keep the part that had already arrived. The last
  // completed exchange saved itself; this only ever adds to that.
  const flushCurrentConversation = () => {
    if (messages.length > 0) void persistConversation(messages)
  }

  // Switch to a saved conversation: transcript, model and system prompt all
  // come back, so you land exactly where you left it.
  const openConversation = async (id: number) => {
    abortRef.current?.abort()
    abortRef.current = null
    const conversation = await getConversation(id)
    createRef.current = null
    setMessages(conversation.messages)
    setAttachments([])
    // The conversation now on screen came FROM the server, so whatever was
    // wrong with saving the last one does not apply to it — and the flush on
    // the way out must not report back onto it either.
    setSaveError(null)
    conversationGenerationRef.current += 1
    pickModel(conversation.model ?? 'auto')
    updateSystemPrompt(conversation.systemPrompt ?? '')
    adoptConversation(conversation.id, conversation.title)
    followRef.current = true
    inputRef.current?.focus()
  }

  const handleSelectConversation = (id: number) => {
    if (id === conversationIdRef.current) return
    if (!confirmDiscardUnsaved()) return
    flushCurrentConversation()
    openConversation(id).catch(err => {
      console.error('[playground] could not open the conversation', err)
      toast.error(t('playgroundSessions.loadFailed'))
      refreshConversations()
    })
  }

  // "New conversation" and "Clear" are the same move now: bank the current
  // transcript, then start with a blank one. The old chat stays in the sidebar.
  const handleNewConversation = () => {
    if (!confirmDiscardUnsaved()) return
    flushCurrentConversation()
    resetConversationState()
    inputRef.current?.focus()
  }

  const handleRenameConversation = (id: number, title: string) => {
    // Title only: a rename must not race the transcript of an in-flight answer
    // away, which is exactly what re-sending messages here would risk.
    updateConversation(id, { title })
      .then(saved => {
        if (conversationIdRef.current === id) titleRef.current = saved.title
        refreshConversations()
      })
      .catch(err => {
        console.error('[playground] could not rename the conversation', err)
        toast.error(t('playgroundSessions.renameFailed'))
      })
  }

  const handleDeleteConversation = (id: number) => {
    deleteConversation(id)
      .then(() => {
        // Deleting the open one leaves the Playground on a blank slate, the
        // same state a first-ever visit gets.
        if (conversationIdRef.current === id) resetConversationState()
        refreshConversations()
      })
      .catch(err => {
        console.error('[playground] could not delete the conversation', err)
        toast.error(t('playgroundSessions.deleteFailed'))
      })
  }

  const toggleSidebar = () => {
    setSidebarOpen(open => {
      localStorage.setItem(SIDEBAR_OPEN_KEY, String(!open))
      return !open
    })
  }

  const toggleSettings = () => {
    setSettingsOpen(open => {
      localStorage.setItem(SETTINGS_OPEN_KEY, String(!open))
      return !open
    })
  }

  // Reopen whatever was on screen before the reload. A stored id that no longer
  // exists (deleted in another tab) just falls back to an empty transcript.
  useEffect(() => {
    const stored = readActiveConversationId()
    if (stored === null) return
    // The state it sets lands after the fetch resolves, not during this body —
    // restoring the session IS synchronising React with an external system.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    openConversation(stored).catch(() => writeActiveConversationId(null))
    // Mount only: this restores the session, it does not track later changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Read a fusion SSE stream, updating the assistant message in place as panel
  // answers + the judge arrive (additive `_fusion` frames) and the final answer
  // streams as content deltas.
  const streamFusion = async (
    stream: ReadableStream<Uint8Array>,
    baseMessages: ChatMessage[],
    start: number,
    save: (msgs: ChatMessage[]) => Promise<void>,
  ) => {
    const reader = stream.getReader()
    const dec = new TextDecoder()
    let buf = ''
    let finalContent = ''
    let failure: string | null = null
    const panel: FusionPanelEntry[] = []
    let judge: { platform: string; model: string } | null = null

    // Returns the transcript it rendered, so the final flush can hand the
    // finished exchange straight to the save without rebuilding it.
    const flush = (streaming: boolean): ChatMessage[] => {
      const next: ChatMessage[] = [...baseMessages, ...fusionReply(
        finalContent,
        { latency: Date.now() - start, fusionPanel: [...panel], fusionJudge: judge, fusionStreaming: streaming },
        failure,
      )]
      setMessages(next)
      return next
    }
    flush(true)

    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        const tl = line.trim()
        if (!tl.startsWith('data:')) continue
        const d = tl.slice(5).trim()
        if (d === '[DONE]') continue
        let obj: any
        try { obj = JSON.parse(d) } catch { continue }
        if (obj._fusion) {
          if (obj._fusion.event === 'panel') {
            panel.push({ platform: obj._fusion.platform, model: obj._fusion.model, status: obj._fusion.status, content: obj._fusion.content, error: obj._fusion.error })
          } else if (obj._fusion.event === 'judge') {
            judge = { platform: obj._fusion.platform, model: obj._fusion.model }
          }
          flush(true)
        } else if (obj.error) {
          // An error bubble, not a reply: it is shown and saved as one, and
          // never replayed to the model on the next turn.
          failure = String(obj.error.message ?? t('common.unknownError'))
          flush(true)
        } else if (obj.choices) {
          const delta = obj.choices[0]?.delta?.content
          if (delta) { finalContent += delta; flush(true) }
        }
      }
    }
    // The exchange is complete: one save, here, never per delta.
    await save(flush(false))
  }

  // Read a plain (non-fusion) OpenAI chat stream, filling the assistant bubble
  // in place as content and reasoning deltas land. The routing metadata is
  // already known — it rides on the response headers, which arrive before the
  // first frame — so the only thing the stream adds is the latency, measured
  // to the last frame rather than to the first.
  const streamChat = async (
    stream: ReadableStream<Uint8Array>,
    baseMessages: ChatMessage[],
    start: number,
    routedVia: string | null,
    fallbackAttempts: string | null,
    save: (msgs: ChatMessage[]) => Promise<void>,
    webSearchMeta?: WebSearchMeta,
  ) => {
    const via = routedVia
      ? { platform: routedVia.split('/')[0], model: routedVia.split('/').slice(1).join('/') }
      : undefined
    let content = ''
    let reasoning = ''
    let failure: string | null = null

    // Returns the transcript it rendered, so the final flush can hand the
    // finished exchange straight to the save without rebuilding it.
    const flush = (streaming: boolean): ChatMessage[] => {
      const next: ChatMessage[] = [...baseMessages]
      // A stream that broke before the first token has nothing to show but the
      // error; one that broke halfway keeps what it managed to say.
      if (content || reasoning || failure === null) {
        next.push({
          role: 'assistant',
          content,
          ...(reasoning ? { reasoning } : {}),
          ...(streaming ? { streaming: true } : {}),
          meta: {
            platform: via?.platform,
            model: via?.model,
            latency: Date.now() - start,
            fallbackAttempts: fallbackAttempts ? parseInt(fallbackAttempts) : undefined,
            ...(webSearchMeta ? { webSearch: webSearchMeta } : {}),
          },
        })
      }
      if (failure !== null) next.push({ role: 'assistant', isError: true, content: failure })
      setMessages(next)
      return next
    }

    await readChatStream(stream, {
      onDelta: text => { content += text; flush(true) },
      onReasoning: text => { reasoning += text; flush(true) },
      onError: message => { failure = message; flush(true) },
    })
    // The exchange is complete: one save, here, never per delta.
    await save(flush(false))
  }

  // Stage dropped/pasted/picked files. Every rejection is reported by name so a
  // silently missing attachment is impossible; accepted files are added in one
  // batch after the async reads settle.
  const addFiles = async (files: File[]) => {
    if (files.length === 0) return
    const accepted: Attachment[] = []
    let imageBytes = pendingImages.reduce((sum, url) => sum + dataUrlBytes(url), 0)
    // Text files share one per-message budget, because they all land in the prompt.
    let textBytes = attachedTextBytes(attachments)

    for (const file of files) {
      if (attachments.length + accepted.length >= MAX_ATTACHMENTS) {
        toast.error(t('playground.attachTooMany', { count: MAX_ATTACHMENTS }))
        break
      }
      const kind = classifyFile(file)
      if (!kind) {
        toast.error(t('playground.attachUnsupported', { name: file.name }))
        continue
      }
      try {
        if (kind === 'image') {
          const dataUrl = await readImageAttachment(file)
          if (imageBytes + dataUrlBytes(dataUrl) > MAX_TOTAL_IMAGE_BYTES) {
            toast.error(t('playground.attachTooLarge', { name: file.name, max: formatBytes(MAX_TOTAL_IMAGE_BYTES) }))
            continue
          }
          imageBytes += dataUrlBytes(dataUrl)
          accepted.push({ id: `${Date.now()}-${accepted.length}-${file.name}`, kind, name: file.name, dataUrl })
        } else {
          const text = await readTextAttachment(file, textBytes)
          textBytes += file.size
          accepted.push({ id: `${Date.now()}-${accepted.length}-${file.name}`, kind, name: file.name, text })
        }
      } catch (err) {
        const reason = err instanceof AttachmentError ? err.reason : 'unreadable'
        toast.error(reason !== 'too-large'
          ? t('playground.attachFailed', { name: file.name })
          : kind === 'text'
            ? t('playground.attachTextTooLarge', {
                name: file.name,
                size: formatBytes(file.size),
                max: formatBytes(MAX_TEXT_BYTES),
              })
            : t('playground.attachTooLarge', { name: file.name, max: formatBytes(MAX_IMAGE_BYTES) }))
      }
    }
    if (accepted.length > 0) setAttachments(prev => [...prev, ...accepted])
  }

  const removeAttachment = (id: string) => setAttachments(prev => prev.filter(a => a.id !== id))

  /**
   * The exact envelope posted to /v1/chat/completions. Extracted so the
   * composer's size indicator measures the same object handleSend sends — a
   * warning computed from a near-miss approximation of the body would be worse
   * than none, since the one number that matters is the one body-parser sees.
   *
   * Key order is deliberate (messages, sampling, model, stream): it matches
   * what this page has always sent.
   */
  const buildRequestBody = useCallback(async (msgs: ChatMessage[], searchContext: string | null) => {
    const sysPrompt = systemPrompt.trim()
    // Error bubbles are this page talking, not the model, so they never go
    // back as turns; a reopened chat holds stored image references, and the
    // model gets the same data URIs it always did.
    const history = await Promise.all(requestHistory(msgs).map(async m => ({
      role: m.role,
      content: toMessageContent(m.content, await resolveImagesForRequest(m.images)),
    })))
    const body: any = {
      messages: [
        ...(sysPrompt ? [{ role: 'system', content: sysPrompt }] : []),
        ...(searchContext ? [{ role: 'system', content: searchContext }] : []),
        ...history,
      ],
      // Only the knobs switched on in the settings rail: temperature, top_p
      // and max_tokens, spelled as /v1/chat/completions parses them. An
      // untouched rail adds nothing at all, leaving provider defaults alone.
      ...samplingRequestParams(sampling),
      // reasoning_effort (+ reasoning.max_tokens when a budget is on) only
      // for a model known to honor them; nothing at all otherwise.
      ...reasoningRequestParams(reasoningChoice),
    }
    if (selectedModel !== 'auto') body.model = selectedModel
    // Everything streams: fusion so you can watch the panel and the judge
    // arrive, every other model so the answer appears token by token instead
    // of after a silent minute.
    body.stream = true
    return body
  }, [systemPrompt, sampling, selectedModel, reasoningChoice])

  // Running size of the request the next send would make, so the composer can
  // warn while there is still room to act. Split in two on purpose: the
  // committed transcript is where the base64 images live and is re-measured
  // only when it changes, while the draft — the part that moves on every
  // keystroke — is measured on its own. The sum is a few bytes short of the
  // real envelope (the separators between messages), which is immaterial
  // against a 25MB ceiling; the block in handleSend is the exact check.
  // Measured in an effect rather than a memo: resolving stored images back to
  // the data URIs a request carries is async (#2383). Each image is fetched
  // once per page load and cached, so every later re-measure is a map lookup,
  // and the first one for a reopened chat rides along with the fetch its
  // thumbnails already make.
  const [historyPayloadBytes, setHistoryPayloadBytes] = useState(0)
  useEffect(() => {
    let live = true
    void buildRequestBody(messages, null)
      .then(body => { if (live) setHistoryPayloadBytes(serializedBytes(JSON.stringify(body))) })
      // An image that will not load is the send's problem to report, not the
      // size indicator's: keep the last good number instead of showing zero.
      .catch(() => {})
    return () => { live = false }
  }, [messages, buildRequestBody])
  const draftPayloadBytes = useMemo(() => serializedBytes(JSON.stringify({
    role: 'user',
    content: composeText(input.trim(), attachments),
    ...(pendingImages.length > 0 ? { images: pendingImages } : {}),
  })), [input, attachments, pendingImages])
  const projectedPayloadBytes = historyPayloadBytes + draftPayloadBytes
  const payloadWarning = payloadStatus(projectedPayloadBytes, requestBodyLimitBytes) !== 'ok'

  // Text only: the thumbnails on screen are not part of this, and the banner
  // says so by calling it a transcript rather than a backup.
  const copyTranscript = () => {
    const transcript = messages
      .map(m => `${m.role === 'user' ? '## You' : '## Assistant'}\n\n${m.content}`)
      .join('\n\n')
    void copyText(transcript).then(ok => {
      if (ok) toast.success(t('playground.notSavedCopied'))
      else toast.error(t('playground.notSavedCopyFailed'))
    })
  }

  const handleSend = async () => {
    const text = input.trim()
    if ((!text && attachments.length === 0) || loading) return

    // Text-like files are inlined into the prompt; images ride along as data
    // URIs and become `image_url` parts in the request envelope below.
    const userMsg: ChatMessage = {
      role: 'user',
      content: composeText(text, attachments),
      ...(pendingImages.length > 0 ? { images: pendingImages } : {}),
    }
    const newMessages = [...messages, userMsg]

    // Refuse an over-limit request HERE, before a single piece of state moves:
    // what you typed and what you attached are still in the composer, so the
    // way out is to drop an attachment or start a new conversation — not to
    // retype the question. Sent anyway, this would 413 inside body-parser
    // before routing, which produces no fallback attempt and no analytics row.
    const preflight = measureRequestBody(await buildRequestBody(newMessages, null))
    if (payloadStatus(preflight.bytes, requestBodyLimitBytes) === 'over') {
      toast.error(t('playground.payloadBlocked', {
        size: formatPayloadSize(preflight.bytes),
        limit: formatPayloadSize(requestBodyLimitBytes ?? preflight.bytes),
      }))
      return
    }

    // Your own message always brings the transcript back down, however far up
    // you had scrolled to read.
    followRef.current = true
    setMessages(newMessages)
    setInput('')
    setAttachments([])
    setLoading(true)
    inputRef.current?.focus()

    // The server row is born HERE — with the first message, not on arrival at
    // the page — so a visit that sends nothing leaves no trace in the sidebar.
    // Not awaited: the create runs alongside the completion, and every save
    // below waits on the same promise. It is captured now, so the reply saves
    // into THIS conversation even if the user opens another one meanwhile.
    const target = conversationIdFor(newMessages)
    const save = (msgs: ChatMessage[]) => persistConversation(msgs, target)

    // One controller for the whole send, web search included, so leaving the
    // conversation (or clearing it) cancels the search as well as the answer.
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (keyData?.apiKey) headers['Authorization'] = `Bearer ${keyData.apiKey}`
      const base = import.meta.env.BASE_URL.replace(/\/$/, '')

      // Web search first, when it is on and there is a question to look up. A
      // failed search is reported and the question is answered without it.
      let searchContext: string | null = null
      let webSearchMeta: WebSearchMeta | undefined
      if (webSearchOn && text) {
        const searchStart = Date.now()
        try {
          const res = await fetch(`${base}/v1/search`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ query: text, max_results: 5 }),
            signal: controller.signal,
          })
          if (!res.ok) {
            const err = await res.json().catch(() => ({ error: { message: `HTTP ${res.status}` } }))
            throw new Error(err.error?.message ?? err.message ?? `HTTP ${res.status}`)
          }
          const found = await res.json() as SearchResult
          if (found.results.length > 0) {
            searchContext = searchContextMessage(found)
            webSearchMeta = {
              engine: searchProviderName(found.provider),
              latency: Date.now() - searchStart,
              sources: found.results.map(r => ({ title: r.title, url: r.url })),
            }
          }
        } catch (err) {
          if ((err as Error)?.name === 'AbortError') throw err
          toast.error(t('search.playgroundFailed', { reason: err instanceof Error ? err.message : String(err) }))
        }
      }

      const isFusion = selectedModel === 'fusion'

      // Serialise once and send THAT string, so the bytes measured are the
      // bytes transmitted. Awaited because a reopened chat stores its images
      // by reference (#2383) and they are fetched back to data URIs here —
      // which is also why the abort check follows it. The pre-flight above
      // already cleared the transcript itself; this re-check catches the one
      // thing it could not know: web search context, fetched since, rides
      // along as another system message.
      const { payload, bytes } = measureRequestBody(await buildRequestBody(newMessages, searchContext))
      if (controller.signal.aborted) return
      if (payloadStatus(bytes, requestBodyLimitBytes) === 'over') {
        const message = t('playground.payloadBlocked', {
          size: formatPayloadSize(bytes),
          limit: formatPayloadSize(requestBodyLimitBytes ?? bytes),
        })
        toast.error(message)
        // The question is already on screen and is worth keeping; mark why it
        // went unanswered rather than leaving a user turn with no reply.
        const blocked: ChatMessage[] = [...newMessages, { role: 'assistant', isError: true, content: message }]
        setMessages(blocked)
        await save(blocked)
        return
      }

      const start = Date.now()
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: payload,
        signal: controller.signal,
      })

      const latency = Date.now() - start
      const routedVia = res.headers.get('X-Routed-Via')
      const fallbackAttempts = res.headers.get('X-Fallback-Attempts')

      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: { message: `HTTP ${res.status}` } }))
        const isPausedRateLimit =
          res.status === 429 &&
          (err.error?.code === 'rate_limit_exceeded' ||
            typeof err.error?.pausedKeyCount === 'number' ||
            typeof err.error?.retryAtMs === 'number')
        // A refused request still ends an exchange, and the question that
        // provoked it is worth keeping — save the error bubble along with it.
        const failed: ChatMessage[] = [...newMessages, {
          role: 'assistant',
          isError: true,
          content: err.error?.message ?? t('common.unknownError'),
          ...(isPausedRateLimit ? {
            pauseInfo: {
              pausedKeyCount: typeof err.error?.pausedKeyCount === 'number' ? err.error.pausedKeyCount : undefined,
              retryAtMs: typeof err.error?.retryAtMs === 'number' ? err.error.retryAtMs : null,
              allReturnSameMinute: typeof err.error?.allReturnSameMinute === 'boolean' ? err.error.allReturnSameMinute : undefined,
            },
          } : {}),
        }]
        setMessages(failed)
        await save(failed)
        return
      }

      if (isFusion && res.body) {
        await streamFusion(res.body, newMessages, start, save)
        return
      }

      // The proxy answers a streamed request with SSE or not at all (every
      // pre-commit failure is a non-2xx JSON body, already handled above), but
      // fall back to the buffered path rather than trusting that: a proxy in
      // front of us, or a future non-streaming route, can still hand back JSON.
      if (!isFusion && res.body && (res.headers.get('Content-Type') ?? '').includes('text/event-stream')) {
        await streamChat(res.body, newMessages, start, routedVia, fallbackAttempts, save, webSearchMeta)
        return
      }

      const data = await res.json()
      const content = data.choices?.[0]?.message?.content ?? JSON.stringify(data, null, 2)
      const via = data._routed_via ?? (routedVia ? {
        platform: routedVia.split('/')[0],
        model: routedVia.split('/').slice(1).join('/'),
      } : undefined)

      // Fusion responses carry a structured routing summary so we can show the
      // panel models that replied + the judge, rather than parsing the compact
      // X-Routed-Via string.
      const fusion = data._fusion as
        | { panel: { platform: string; model: string }[]; judge: { platform: string; model: string } | null }
        | undefined

      const answered: ChatMessage[] = [...newMessages, {
        role: 'assistant',
        content,
        meta: {
          platform: via?.platform,
          model: via?.model,
          latency,
          fallbackAttempts: fallbackAttempts ? parseInt(fallbackAttempts) : undefined,
          fusionPanel: fusion?.panel,
          fusionJudge: fusion?.judge,
          ...(webSearchMeta ? { webSearch: webSearchMeta } : {}),
        },
      }]
      setMessages(answered)
      await save(answered)
    } catch (err: any) {
      // Clearing the chat (or leaving the page) aborts the stream on purpose —
      // that is not a failure to report, and the transcript it belonged to is
      // already gone.
      if (err?.name === 'AbortError' || controller.signal.aborted) return
      const failed: ChatMessage[] = [...newMessages, {
        role: 'assistant',
        isError: true,
        content: err.message,
      }]
      setMessages(failed)
      await save(failed)
    } finally {
      setLoading(false)
      setTimeout(() => inputRef.current?.focus(), 0)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleSend()
    }
  }

  // "Clear" no longer throws the chat away: it starts a NEW conversation and
  // leaves the old one in the sidebar. (resetConversationState stops an open
  // stream too, or its next frame would paste the half-finished answer back
  // into the empty transcript.)

  // Searchable picker options: auto + fusion pinned at the top, then every model
  // ordered BY INTELLIGENCE — size tier first (Frontier→Small), then the catalog
  // rank within the tier, name as the final tiebreaker. (Raw intelligence_rank is
  // per-provider, not global, so tier-first matches the server's preset; #135.)
  const pickerOptions = [
    { value: 'auto', label: t('playground.autoModel'), sub: '', isNew: false, platforms: [] as string[] },
    { value: 'fusion', label: t('playground.fusionModel'), sub: '', isNew: false, platforms: [] as string[] },
    ...chainOptions,
    ...modelOptions
      .slice()
      .sort((a, b) =>
        a.sizeTier - b.sizeTier ||
        a.intelligenceRank - b.intelligenceRank ||
        a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }))
      .map(o => ({
        value: o.value,
        label: o.label,
        sub: o.providerCount > 1 ? t('models.providerCount', { count: o.providerCount }) : o.platform,
        isNew: false,
        // Provider names for the multi-provider hover + search; empty when solo.
        platforms: o.providerCount > 1 ? o.platforms : [],
        // With images staged, flag (and dim) the models that can't read them.
        // Only a hint — sending anyway is allowed and the server decides.
        note: pendingImages.length > 0 && !visionValues.has(o.value)
          ? t('playground.noVisionBadge')
          : undefined,
      })),
  ]
  function pickModel(v: string) {
    setSelectedModel(v)
    localStorage.setItem('playground.model', v)
  }

  const activeModelLabel = selectedModel === 'auto'
    ? t('playground.autoModel')
    : selectedModel === 'fusion'
    ? t('playground.fusionModel')
    : selectedModel.startsWith('auto:')
    // A remembered chain whose name has since changed (or been deleted) has no
    // option left to read a label from; the raw id is still the truth.
    ? chainOptions.find(o => o.value === selectedModel)?.label ?? selectedModel
    : modelOptions.find(o => o.value === selectedModel)?.label ?? selectedModel

  return (
    // Three columns, edge to edge: conversations, the chat, the settings rail.
    // The page is a flex child of the shell's full-bleed container, so it is
    // exactly as tall as what the navbar leaves and nothing here scrolls except
    // the three panes that mean to. The transcript keeps its OWN scroll
    // container in the middle column — transcriptRef and the follow-the-stream
    // behaviour are untouched by the reshuffle.
    // Every lucide icon in the three panes draws at 1.5 instead of the default
    // 2: the page is dense with small glyphs and the bold stroke read heavy.
    <div className="flex min-h-0 flex-1 overflow-hidden [&_svg]:stroke-[1.5]">
      <ConversationSidebar
        conversations={conversations}
        activeId={conversationId}
        open={sidebarOpen}
        onToggle={toggleSidebar}
        onNew={handleNewConversation}
        onSelect={handleSelectConversation}
        onRename={handleRenameConversation}
        onDelete={handleDeleteConversation}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <div ref={transcriptRef} className="min-h-0 flex-1 overflow-y-auto p-6">
          {/* The chat sits in a centred column; the composer below shares its width. */}
          <div className="mx-auto h-full w-full max-w-3xl space-y-4">
          {messages.length === 0 ? (
            <div className="flex items-center justify-center h-full text-center">
              <div className="space-y-2 max-w-sm">
                <p className="text-base font-medium">{t('playground.emptyTitle')}</p>
                <p className="text-sm text-muted-foreground">
                  {t('playground.emptyDescription', { model: activeModelLabel })}
                </p>
              </div>
            </div>
          ) : (
            <>
              {messages.map((msg, i) => {
                const fusionPanel = msg.meta?.fusionPanel
                const okPanel = fusionPanel?.filter(p => p.status !== 'failed') ?? []
                // Skip an empty assistant bubble while the fusion trace is still
                // streaming in (no final answer yet) — the trace shows below.
                // Reasoning that arrives before the first answer token counts:
                // that IS the bubble's content for the moment.
                const showBubble = msg.role === 'user' || msg.content.length > 0 || !!msg.reasoning
                return (
                  <div key={i} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                    {/* The user speaks in a bubble; the assistant answers as plain
                        text across the whole column — no box, no padding, no fill.
                        Errors keep their tinted box so they read as errors. */}
                    <div className={`flex flex-col gap-1 ${msg.role === 'user' ? 'max-w-[80%] items-end' : 'w-full items-start'}`}>
                      {showBubble && (
                        <div
                          className={`group relative text-sm leading-relaxed ${
                            msg.role === 'user'
                              ? 'rounded-2xl bg-primary px-4 py-2.5 text-primary-foreground'
                              : msg.isError && msg.pauseInfo
                                ? 'w-full'
                                : msg.isError
                                  ? 'rounded-2xl border border-destructive/25 bg-destructive/10 px-4 py-2.5 text-destructive'
                                  : 'w-full'
                          }`}
                        >
                          {msg.images && msg.images.length > 0 && (
                            <div className="mb-2 flex flex-wrap gap-1.5">
                              {msg.images.map((src, n) => (
                                <ChatImage key={n} src={src} className="size-20 rounded-lg object-cover" />
                              ))}
                            </div>
                          )}
                          {msg.isError && msg.pauseInfo ? (
                            <PausedKeysBanner
                              compact
                              override={{
                                pausedCount: msg.pauseInfo.pausedKeyCount,
                                soonestResumeAtMs: msg.pauseInfo.retryAtMs ?? null,
                                allReturnSameMinute: msg.pauseInfo.allReturnSameMinute,
                              }}
                            />
                          ) : msg.isError ? (
                            <div className="flex items-start gap-2">
                              <CircleAlert className="mt-0.5 size-4 shrink-0" />
                              <div className="min-w-0">
                                <p className="font-medium">{t('playground.errorTitle')}</p>
                                <p className="whitespace-pre-wrap break-words">{msg.content}</p>
                              </div>
                            </div>
                          ) : msg.role === 'assistant' ? (
                            <>
                              {(msg.reasoning || (msg.meta?.webSearch && msg.meta.webSearch.sources.length > 0)) && (
                                <ReplyTrace
                                  reasoning={msg.reasoning}
                                  search={msg.meta?.webSearch}
                                  answerStarted={msg.content.length > 0}
                                />
                              )}
                              <ArtifactHostContext.Provider value={artifactHost}>
                                <Markdown>{msg.content}</Markdown>
                              </ArtifactHostContext.Provider>
                            </>
                          ) : (
                            <div className="whitespace-pre-wrap">{msg.content}</div>
                          )}
                          {msg.meta && (
                            <div className="flex items-center gap-2 mt-2 flex-wrap text-[11px] opacity-70 tabular-nums">
                              {(fusionPanel || msg.meta.fusionStreaming) ? (
                                <>
                                  {okPanel.length > 0 && (
                                    <span>
                                      {t('playground.fusionPanel')}:{' '}
                                      <span className="font-mono">{okPanel.map(fusionRouteLabel).join(', ')}</span>
                                    </span>
                                  )}
                                  {msg.meta.fusionJudge && (
                                    <span>
                                      · {t('playground.fusionJudge')}:{' '}
                                      <span className="font-mono">{fusionRouteLabel(msg.meta.fusionJudge)}</span>
                                    </span>
                                  )}
                                  {msg.meta.latency != null && <span>· {msg.meta.latency} ms</span>}
                                </>
                              ) : (
                                <>
                                  {/* The maker's mark stands in for the host's name; the
                                      host is in the tooltip. Unknown makers get a neutral glyph. */}
                                  {(msg.meta.model || msg.meta.platform) && (
                                    <ModelMakerIcon modelId={msg.meta.model} platform={msg.meta.platform} className="size-3" />
                                  )}
                                  {msg.meta.model && <span className="font-mono">{msg.meta.model}</span>}
                                  {/* Which provider served it is known from the
                                      response headers straight away; the timing
                                      only means something once the last frame
                                      has landed. */}
                                  {msg.meta.latency != null && !msg.streaming && <span>· {msg.meta.latency} ms</span>}
                                  {msg.meta.fallbackAttempts != null && msg.meta.fallbackAttempts > 0 && (
                                    <span>· {msg.meta.fallbackAttempts} {msg.meta.fallbackAttempts > 1 ? t('playground.fallbacks') : t('playground.fallback')}</span>
                                  )}
                                </>
                              )}
                              {msg.role === 'assistant' && !msg.isError && msg.content && (
                                <CopyButton
                                  text={msg.content}
                                  label={t('playground.copyReply')}
                                  className="size-5 border-0 bg-transparent opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-60 hover:!opacity-100"
                                />
                              )}
                            </div>
                          )}
                          {!msg.meta && msg.role === 'assistant' && !msg.isError && msg.content && (
                            <CopyButton
                              text={msg.content}
                              label={t('playground.copyReply')}
                              className="mt-1 size-5 border-0 bg-transparent opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-60 hover:!opacity-100"
                            />
                          )}
                        </div>
                      )}
                      {msg.role === 'assistant' && fusionPanel && fusionPanel.length > 0 && (
                        <FusionTrace
                          panel={fusionPanel}
                          judge={msg.meta?.fusionJudge}
                          streaming={msg.meta?.fusionStreaming}
                          answerStarted={msg.content.length > 0}
                        />
                      )}
                    </div>
                  </div>
                )
              })}
              {/* Typing dots until the reply starts materialising — which is
                  the first fusion frame, the first token of a stream, or the
                  whole message on the buffered path. */}
              {loading && messages[messages.length - 1]?.role === 'user' && (
                <div className="flex justify-start">
                  <div className="py-2">
                    <div className="flex gap-1">
                      <span className="size-1.5 rounded-full bg-muted-foreground/50 animate-bounce" style={{ animationDelay: '0ms' }} />
                      <span className="size-1.5 rounded-full bg-muted-foreground/50 animate-bounce" style={{ animationDelay: '150ms' }} />
                      <span className="size-1.5 rounded-full bg-muted-foreground/50 animate-bounce" style={{ animationDelay: '300ms' }} />
                    </div>
                  </div>
                </div>
              )}
              <div ref={messagesEndRef} />
            </>
          )}
          </div>
        </div>

        <div
          className={`mx-auto w-full max-w-3xl px-6 pb-4 pt-1 transition-colors ${dragging ? 'rounded-2xl bg-primary/5 ring-1 ring-inset ring-primary/40' : ''}`}
          onDragOver={e => { e.preventDefault(); setDragging(true) }}
          onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false) }}
          onDrop={e => {
            e.preventDefault()
            setDragging(false)
            addFiles([...e.dataTransfer.files])
          }}
        >
          {attachments.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-2">
              {attachments.map(a => (
                <div key={a.id} className="relative flex items-center gap-1.5 rounded-lg border bg-background py-1 pl-1.5 pr-6 text-xs">
                  {a.kind === 'image' && a.dataUrl
                    ? <img src={a.dataUrl} alt="" className="size-8 rounded object-cover" />
                    : <FileText className="size-4 shrink-0 text-muted-foreground" />}
                  <span className="max-w-[140px] truncate">{a.name}</span>
                  <button
                    type="button"
                    aria-label={t('common.remove')}
                    title={t('common.remove')}
                    onClick={() => removeAttachment(a.id)}
                    className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
          {modelBlindToImages && (
            <div className="mb-2 flex items-start gap-1.5 text-xs text-amber-600 dark:text-amber-400">
              <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
              <span>{t('playground.visionWarning', { model: activeModelLabel })}</span>
            </div>
          )}
          {/* Approaching the body limit. Shown while the next send would still
              be accepted — past it, handleSend refuses and says so instead. */}
          {payloadWarning && (
            <div className="mb-2 flex items-start gap-1.5 text-xs text-amber-600 dark:text-amber-400">
              <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
              <span>{t('playground.payloadWarning', {
                size: formatPayloadSize(projectedPayloadBytes),
                limit: formatPayloadSize(requestBodyLimitBytes ?? projectedPayloadBytes),
              })}</span>
            </div>
          )}
          {/* A conversation the server would not store. Sticky until a save
              succeeds: this used to be a console.error, so the transcript
              simply vanished on the next reload with nothing said. */}
          {saveError && (
            <div
              role="alert"
              className="mb-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive"
            >
              <div className="flex items-start gap-1.5">
                <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
                <div className="min-w-0 space-y-1">
                  <p className="font-medium">{t('playground.notSavedTitle')}</p>
                  {/* The size refusal arrives already explaining itself, with
                      the real numbers in it; anything else gets a prefix that
                      says where the failure came from. */}
                  <p className="text-destructive/90">
                    {saveError.tooLarge
                      ? saveError.reason
                      : t('playground.notSavedFailed', { reason: saveError.reason })}
                  </p>
                  <p className="text-destructive/90">{t('playground.notSavedKeep')}</p>
                  <button
                    type="button"
                    onClick={copyTranscript}
                    className="font-medium underline underline-offset-2 hover:no-underline"
                  >
                    {t('playground.notSavedCopy')}
                  </button>
                </div>
              </div>
            </div>
          )}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={ACCEPT_ATTRIBUTE}
            className="hidden"
            onChange={e => {
              addFiles([...(e.target.files ?? [])])
              e.target.value = ''
            }}
          />
          <LiquidComposer
            inputRef={inputRef}
            value={input}
            onChange={setInput}
            onKeyDown={handleKeyDown}
            onPaste={e => {
              // Screenshot straight from the clipboard; a normal text paste
              // carries no files and falls through untouched.
              const files = [...e.clipboardData.files]
              if (files.length === 0) return
              e.preventDefault()
              addFiles(files)
            }}
            placeholder={t('playground.inputPlaceholder')}
            hasContent={composerHasContent(input, attachments.length)}
            loading={loading}
            onSend={handleSend}
            onAttach={() => fileInputRef.current?.click()}
            labels={{ add: t('playground.addMenu'), attach: t('playground.attach'), send: t('playground.send'), sending: t('playground.sending') }}
            dictation={{
              onUnavailable: dictationUnavailableHint ? () => {
                if (shortcutHintKey) inputRef.current?.focus()
                toast.info(dictationUnavailableHint)
              } : undefined,
              model: dictationModel,
              apiKey: keyData?.apiKey,
              onText: text => {
                setInput(prev => appendDictation(prev, text))
                inputRef.current?.focus()
              },
            }}
            webSearch={{
              enabled: webSearchOn,
              available: webSearchAvailable,
              label: t('search.playgroundToggle'),
              unavailableHint: webSearchUnavailableHint,
              onToggle: updateWebSearch,
            }}
          />
        </div>
      </div>

      {/* Last column, and last in the DOM on purpose: the system prompt textarea
          it carries must never come before the composer's, which is what a
          plain `textarea` selector reaches for. */}
      {/* The artifact panel takes the rail's column while something is open;
          closing it brings the settings rail back as it was. */}
      {artifact ? (
        <ArtifactPanel
          artifact={artifact}
          open={artifactOpen}
          width={artifactWidth}
          onWidthChange={setArtifactWidth}
          onWidthCommit={commitArtifactWidth}
          onClose={closeArtifact}
        />
      ) : (
      <SettingsRail
        open={settingsOpen}
        onToggle={toggleSettings}
        modelValue={selectedModel}
        modelOptions={pickerOptions}
        onSelectModel={pickModel}
        noModels={availableModels.length === 0}
        dictationValue={dictationModel}
        dictationOptions={dictationOptions}
        onSelectDictation={pickDictationModel}
        dictationUnavailableHint={dictationUnavailableHint}
        systemPrompt={systemPrompt}
        onSystemPromptChange={updateSystemPrompt}
        sampling={sampling}
        onSamplingChange={updateSampling}
        reasoning={reasoningControl && reasoningChoice ? { control: reasoningControl, choice: reasoningChoice } : null}
        onReasoningChange={updateReasoning}
        webSearch={webSearch}
        onWebSearchChange={updateWebSearch}
        webSearchAvailable={webSearchAvailable}
        webSearchUnavailableHint={webSearchUnavailableHint}
        webSearchChain={usableEngines.map(e => e.displayName).join(' → ')}
      />
      )}
    </div>
  )
}
