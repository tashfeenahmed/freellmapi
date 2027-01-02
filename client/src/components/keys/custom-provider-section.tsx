import { useState } from 'react'
import { ListPlus } from 'lucide-react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '@/lib/api'
import { invalidateSearchQueries } from '@/lib/search'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { FieldError } from '@/components/ui/field-error'
import { isHttpUrl } from '@/lib/validate'
import { useI18n } from '@/i18n'
import { toast } from '@/lib/toast'
import { DiscoverModelsDialog } from './discover-models-dialog'
import { GroupLabelField } from './group-label-field'

// Split a free-text model field on commas / newlines into a clean id list,
// dropping blanks and duplicates so one endpoint can take several models. (#281)
function parseModelList(raw: string): string[] {
  const seen = new Set<string>()
  return raw
    .split(/[\n,]+/)
    .map(s => s.trim())
    .filter(s => s.length > 0 && !seen.has(s) && seen.add(s))
}

// Asymmetric embedding models (NVIDIA Nemotron 3.5) reject a request that
// carries no input_type, so the operator names the side here.
//
// Three states, because "leave it alone" and "send no input_type" are
// different answers:
//   unset — not specified: send nothing, and keep whatever the model already
//           has on record. The default, and the safe one: re-submitting an
//           existing model (a rename, a family change) must not silently drop
//           the input_type that makes an asymmetric endpoint answer at all.
//   none — explicitly symmetric: send no input_type, and clear a stored
//           value. What every symmetric model (bge-m3, text-embedding-3-*) wants.
//   a side — send that input_type.
//
// 'unset' is a UI-only sentinel: it never reaches the API, which takes the
// field's absence as "no opinion".
const EMBEDDING_INPUT_TYPE_UNSET = 'unset'
const EMBEDDING_INPUT_TYPE_NONE = 'none'
const EMBEDDING_INPUT_TYPES = ['query', 'passage'] as const

// The wire format of a custom decision endpoint (#2148). '/decide' is the
// original contract and the default; System One is what llama.cpp, Ollama and
// LM Studio serve for decision models. The labels are route and format names,
// the same in every language.
const DECISION_FORMATS = [
  { value: 'decide', label: '/decide' },
  { value: 'systemone', label: 'System One' },
] as const
type DecisionFormat = (typeof DECISION_FORMATS)[number]['value']

function parseOptionalPositiveInt(raw: string): { valid: boolean; value: number | undefined } {
  const trimmed = raw.trim()
  if (!trimmed) return { valid: true, value: undefined }
  if (!/^[1-9]\d*$/.test(trimmed)) return { valid: false, value: undefined }
  const n = Number(trimmed)
  return Number.isSafeInteger(n) && n > 0
    ? { valid: true, value: n }
    : { valid: false, value: undefined }
}

// Always rendered inside the Add key dialog: no outer section chrome/heading.
// `onAdded` lets that dialog close (and surface a toast) once a custom model is
// saved.
export function CustomProviderSection({ onAdded }: { onAdded?: () => void } = {}) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [customType, setCustomType] = useState<'chat' | 'embedding' | 'image' | 'audio' | 'transcription' | 'search' | 'decision'>('chat')
  const [baseUrl, setBaseUrl] = useState('')
  const [model, setModel] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [family, setFamily] = useState('')
  // Embedding-only per-model windows (#embedding-rate-limits). Kept as strings
  // like the chat model dialog so a half-typed number never becomes NaN in the
  // payload; blank means "no limit" and is omitted from the request.
  const [rpmLimit, setRpmLimit] = useState('')
  const [rpdLimit, setRpdLimit] = useState('')
  const [tpmLimit, setTpmLimit] = useState('')
  const [tpdLimit, setTpdLimit] = useState('')
  const [apiKey, setApiKey] = useState('')
  // Endpoint group (#1176); blank = the default Custom group.
  const [groupLabel, setGroupLabel] = useState('')
  const [monthlyTokenBudget, setMonthlyTokenBudget] = useState('')
  // Chat models default tools on (modern OpenAI-compatible servers all emit tool
  // calls) and vision off; declare them here or flip them later per model. (#470)
  const [supportsTools, setSupportsTools] = useState(true)
  const [supportsVision, setSupportsVision] = useState(false)
  // "Fetch models" asks the endpoint itself what it serves instead of making the
  // user paste ids from a curl (#488).
  const [discoverOpen, setDiscoverOpen] = useState(false)
  // Which side of an ASYMMETRIC embedding model this endpoint serves. Nemotron
  // 3.5 keeps "query" and "passage" in different vector spaces and rejects a
  // request that carries no input_type with a 400. Symmetric models (bge-m3,
  // text-embedding-3-*) want no input_type at all.
  const [embeddingInputType, setEmbeddingInputType] = useState<string>(EMBEDDING_INPUT_TYPE_UNSET)
  const [decisionFormat, setDecisionFormat] = useState<DecisionFormat>('decide')

  const models = customType === 'chat' ? parseModelList(model) : [model.trim()].filter(Boolean)
  const multiple = customType === 'chat' && models.length > 1

  // Field-level validation: submit stays clickable and reveals what is
  // missing instead of being silently disabled.
  const [attempted, setAttempted] = useState(false)
  const baseUrlError = !baseUrl.trim()
    ? t('validation.required')
    : !isHttpUrl(baseUrl)
      ? `${t('validation.url')} (http://localhost:8080/v1)`
      : null
  const modelError = models.length === 0 ? t('validation.required') : null
  const parsedRpm = parseOptionalPositiveInt(rpmLimit)
  const parsedRpd = parseOptionalPositiveInt(rpdLimit)
  const parsedTpm = parseOptionalPositiveInt(tpmLimit)
  const parsedTpd = parseOptionalPositiveInt(tpdLimit)
  const hasInvalidEmbeddingLimit = customType === 'embedding'
    && (!parsedRpm.valid || !parsedRpd.valid || !parsedTpm.valid || !parsedTpd.valid)

  const { data: embeddingsData } = useQuery<{ families: { family: string }[] }>({
    queryKey: ['embeddings'],
    queryFn: () => apiFetch('/api/embeddings'),
  })

  const addCustom = useMutation({
    meta: { silenceToast: true },
    mutationFn: ({ path, body }: { path: string; body: Record<string, unknown> }) =>
      apiFetch(path, { method: 'POST', body: JSON.stringify(body) }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['keys'] })
      invalidateSearchQueries(queryClient)
      queryClient.invalidateQueries({ queryKey: ['health'] })
      queryClient.invalidateQueries({ queryKey: ['fallback'] })
      queryClient.invalidateQueries({ queryKey: ['models'] })
      queryClient.invalidateQueries({ queryKey: ['embeddings'] })
      queryClient.invalidateQueries({ queryKey: ['media'] })
      queryClient.invalidateQueries({ queryKey: ['decision-models'] })
      setModel('')
      setDisplayName('')
      setFamily('')
      setRpmLimit('')
      setRpdLimit('')
      setTpmLimit('')
      setTpdLimit('')
      setEmbeddingInputType(EMBEDDING_INPUT_TYPE_UNSET)
      setDecisionFormat('decide')
      setMonthlyTokenBudget('')
      setSupportsTools(true)
      setSupportsVision(false)
      if (onAdded) {
        toast.success(t('keys.modelAdded'))
        onAdded()
      }
    },
  })

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (baseUrlError || modelError || hasInvalidEmbeddingLimit) {
      setAttempted(true)
      return
    }
    setAttempted(false)
    const trimmedName = !multiple ? (displayName.trim() || undefined) : undefined
    const common = {
      baseUrl,
      model: models[0],
      displayName: trimmedName,
      label: trimmedName,
      apiKey: apiKey || undefined,
    }
    if (customType === 'chat') {
      addCustom.mutate({
        path: '/api/keys/custom',
        body: {
          baseUrl,
          models,
          displayName: trimmedName,
          label: trimmedName,
          apiKey: apiKey || undefined,
          groupLabel: groupLabel.trim() || undefined,
          monthlyTokenBudget: monthlyTokenBudget.trim() || undefined,
          supportsTools,
          supportsVision,
        },
      })
      return
    }
    if (customType === 'embedding') {
      // Blank means "no limit": the API stores NULL for an omitted field, which
      // is exactly what an embedding row carried before these columns existed.
      // Sending 0 would read as "a limit of zero" and permanently block the row,
      // so a blank field is omitted rather than coerced.
      const limits = {
        rpmLimit: parsedRpm.value,
        rpdLimit: parsedRpd.value,
        tpmLimit: parsedTpm.value,
        tpdLimit: parsedTpd.value,
      }
      addCustom.mutate({
        path: '/api/embeddings/custom',
        body: {
          ...common,
          family: family || undefined,
          // Undefined leaves the model's stored input_type alone; null says
          // "this endpoint is symmetric" and clears it. The field is only sent
          // when the operator actually chose something.
          ...(embeddingInputType === EMBEDDING_INPUT_TYPE_UNSET
            ? {}
            : { inputType: embeddingInputType === EMBEDDING_INPUT_TYPE_NONE ? null : embeddingInputType }),
          ...limits,
        },
      })
      return
    }
    addCustom.mutate({
      path: '/api/media/custom',
      body: {
        ...common,
        modality: customType,
        // Always sent for a decision endpoint: the control shows the format
        // that will be used, so what is on screen is what gets stored.
        ...(customType === 'decision' ? { decisionFormat } : {}),
      },
    })
  }

  const modelPlaceholder = customType === 'chat'
    ? 'qwen3:4b\nllama3:8b'
    : customType === 'embedding'
      ? 'text-embedding-3-small'
      : customType === 'image'
        ? 'gpt-image-1'
        : customType === 'transcription'
          ? 'Systran/faster-whisper-large-v3'
          : customType === 'search'
            ? 'my-search'
            : customType === 'decision'
              ? 'my-decider'
              : 'gpt-4o-mini-tts'
  const addLabel = customType === 'chat'
    ? (multiple ? t('keys.addModels', { count: models.length }) : t('keys.addModel'))
    : customType === 'embedding'
      ? t('keys.addEmbeddingModel')
      : customType === 'image'
        ? t('keys.addImageModel')
        : customType === 'transcription'
          ? t('keys.addTranscriptionModel')
          : customType === 'search'
            ? t('keys.addSearchEngine')
            : customType === 'decision'
              ? t('keys.addDecisionModel')
              : t('keys.addAudioModel')
  // Search and decision endpoints speak a fixed wire contract rather than the
  // OpenAI shape, so say which one before the user points them at a server.
  const contractHint = customType === 'search'
    ? t('keys.customSearchHint')
    : customType === 'decision'
      ? (decisionFormat === 'systemone' ? t('keys.customDecisionHintSystemOne') : t('keys.customDecisionHint'))
      : null

  const form = (
      <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <Label className="text-xs">{t('keys.customType')}</Label>
          <Select value={customType} onValueChange={(v) => setCustomType(v as typeof customType)}>
            <SelectTrigger className="w-[160px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {/* label prop drives the trigger's SelectValue text (Base UI falls
                  back to the raw value without it, showing "chat" instead of
                  the translated label — #837). */}
              <SelectItem value="chat" label={t('keys.customTypeChat')}>{t('keys.customTypeChat')}</SelectItem>
              <SelectItem value="embedding" label={t('keys.customTypeEmbedding')}>{t('keys.customTypeEmbedding')}</SelectItem>
              <SelectItem value="image" label={t('keys.customTypeImage')}>{t('keys.customTypeImage')}</SelectItem>
              <SelectItem value="audio" label={t('keys.customTypeAudio')}>{t('keys.customTypeAudio')}</SelectItem>
              <SelectItem value="transcription" label={t('keys.customTypeTranscription')}>{t('keys.customTypeTranscription')}</SelectItem>
              <SelectItem value="search" label={t('keys.customTypeSearch')}>{t('keys.customTypeSearch')}</SelectItem>
              <SelectItem value="decision" label={t('keys.customTypeDecision')}>{t('keys.customTypeDecision')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5 flex-1 min-w-[240px]">
          <Label className="text-xs">{t('keys.customBaseUrl')}</Label>
          <Input
            value={baseUrl}
            onChange={e => setBaseUrl(e.target.value)}
            placeholder="http://127.0.0.1:11434/v1"
            className="font-mono text-xs"
            aria-invalid={attempted && !!baseUrlError}
          />
          {attempted && <FieldError error={baseUrlError} />}
        </div>
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <Label className="text-xs">{customType === 'chat' ? t('keys.customModels') : t('keys.customModel')}</Label>
            {customType === 'chat' && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => setDiscoverOpen(true)}
                disabled={!!baseUrlError}
              >
                <ListPlus data-icon="inline-start" />
                {t('keys.discoverModels')}
              </Button>
            )}
          </div>
          <Textarea
            value={model}
            onChange={e => setModel(e.target.value)}
            placeholder={modelPlaceholder}
            rows={customType === 'chat' ? 2 : 1}
            className="w-[200px] font-mono text-xs"
            aria-invalid={attempted && !!modelError}
          />
          {attempted && <FieldError error={modelError} />}
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs">{t('keys.customDisplayName')}</Label>
          <Input
            value={displayName}
            onChange={e => setDisplayName(e.target.value)}
            placeholder={multiple ? t('keys.customDisplayNamePerModel') : t('keys.customDisplayNameOptional')}
            disabled={multiple}
            className="w-[150px]"
          />
        </div>
        {customType === 'embedding' && (
          <div className="space-y-1.5">
            <Label className="text-xs">{t('keys.customFamily')}</Label>
            <Input
              value={family}
              onChange={e => setFamily(e.target.value)}
              placeholder={embeddingsData?.families?.[0]?.family ?? t('keys.customFamilyPlaceholder')}
              className="w-[190px] font-mono text-xs"
            />
          </div>
        )}
        {customType === 'embedding' && (
          // Only asymmetric models need this, and only they can be told apart
          // from the symmetric ones by trying: an endpoint that refuses a
          // request without an input_type is the tell. The default is "not
          // specified", which leaves the model's stored choice alone.
          <div className="space-y-1.5">
            <Label className="text-xs">{t('keys.customEmbeddingInputType')}</Label>
            <Select
              value={embeddingInputType}
              onValueChange={(v) => setEmbeddingInputType(v ?? EMBEDDING_INPUT_TYPE_UNSET)}
            >
              <SelectTrigger className="w-[150px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={EMBEDDING_INPUT_TYPE_UNSET} label={t('keys.customEmbeddingInputTypeUnset')}>
                  {t('keys.customEmbeddingInputTypeUnset')}
                </SelectItem>
                <SelectItem value={EMBEDDING_INPUT_TYPE_NONE} label={t('keys.customEmbeddingInputTypeNone')}>
                  {t('keys.customEmbeddingInputTypeNone')}
                </SelectItem>
                {EMBEDDING_INPUT_TYPES.map(it => (
                  <SelectItem key={it} value={it} label={it}>{it}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        {/* Decision model warning */}
        {customType === 'chat' && models.some(m => m.isDecisionModel || m.hasExistingDecisionRegistration) && (
          <div className="space-y-1.5 p-3 bg-yellow-50 rounded border border-yellow-300">
            <p className="text-sm text-yellow-800 font-medium">
              {t('keys.decisionModelWarning')}
            </p>
            <p className="text-xs text-yellow-600">
              {models.filter(m => m.isDecisionModel || m.hasExistingDecisionRegistration)
                .map(m => m.id)
                .join(', ')} {t('keys.areDecisionModels')}
            </p>
            <p className="text-xs text-yellow-500">
              {t('keys.decisionModelWarningDetails')}
            </p>
          </div>
        )}
        {customType === 'embedding' && (
          // The same four windows the chat custom-model dialog collects, so an
          // operator can bound an embedding model's own spend. Blank = no limit
          // (NULL), matching a row that predates these columns. The ACCOUNT-wide
          // per-minute cap is not configured here: it belongs to the provider,
          // not the model, and applies to embeddings automatically.
          <div className="space-y-1.5">
            <Label className="text-xs">{t('keys.modelRateLimits')}</Label>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={rpmLimit}
                onChange={e => setRpmLimit(e.target.value)}
                inputMode="numeric"
                placeholder={t('models.limitRpm')}
                aria-label={t('models.limitRpmHint')}
                aria-invalid={attempted && !parsedRpm.valid}
                className="w-[80px] font-mono text-xs"
              />
              <Input
                value={rpdLimit}
                onChange={e => setRpdLimit(e.target.value)}
                inputMode="numeric"
                placeholder={t('models.limitRpd')}
                aria-label={t('models.limitRpdHint')}
                aria-invalid={attempted && !parsedRpd.valid}
                className="w-[80px] font-mono text-xs"
              />
              <Input
                value={tpmLimit}
                onChange={e => setTpmLimit(e.target.value)}
                inputMode="numeric"
                placeholder={t('models.limitTpm')}
                aria-label={t('models.limitTpmHint')}
                aria-invalid={attempted && !parsedTpm.valid}
                className="w-[80px] font-mono text-xs"
              />
              <Input
                value={tpdLimit}
                onChange={e => setTpdLimit(e.target.value)}
                inputMode="numeric"
                placeholder={t('models.limitTpd')}
                aria-label={t('models.limitTpdHint')}
                aria-invalid={attempted && !parsedTpd.valid}
                className="w-[80px] font-mono text-xs"
              />
            </div>
          </div>
        )}
        {customType === 'decision' && (
          // Which request the endpoint speaks. A wrong pick answers with
          // something that is not a decision, and the key check says so.
          <div className="space-y-1.5">
            <Label className="text-xs">{t('keys.customDecisionFormat')}</Label>
            {/* items lets the closed trigger show the label, not the raw value
                (same as the Try it model picker on the Decision page). */}
            <Select
              items={DECISION_FORMATS}
              value={decisionFormat}
              onValueChange={(v) => setDecisionFormat((v ?? 'decide') as DecisionFormat)}
            >
              <SelectTrigger className="w-[150px]" aria-label={t('keys.customDecisionFormat')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DECISION_FORMATS.map(f => (
                  <SelectItem key={f.value} value={f.value} label={f.label}>{f.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        {customType === 'chat' && (
          <div className="space-y-1.5">
            <Label className="text-xs">{t('keys.customCapabilities')}</Label>
            <div className="flex h-9 items-center gap-4">
              <label className="flex items-center gap-1.5 text-xs">
                <Switch size="sm" checked={supportsTools} onCheckedChange={setSupportsTools} />
                <span>{t('models.tools')}</span>
              </label>
              <label className="flex items-center gap-1.5 text-xs">
                <Switch size="sm" checked={supportsVision} onCheckedChange={setSupportsVision} />
                <span>{t('models.vision')}</span>
              </label>
            </div>
          </div>
        )}
        <div className="space-y-1.5">
          <Label className="text-xs">{t('keys.customApiKey')}</Label>
          <Input
            type="password"
            value={apiKey}
            onChange={e => setApiKey(e.target.value)}
            placeholder={t('keys.customDisplayNameOptional')}
            className="w-[150px] font-mono text-xs"
          />
        </div>
        {customType === 'chat' && (
          <GroupLabelField value={groupLabel} onChange={setGroupLabel} className="w-[150px]" showHint={false} />
        )}
        {customType === 'chat' && (
          <div className="space-y-1.5">
            <Label className="text-xs" htmlFor="custom-monthly-token-budget">{t('models.monthlyTokenBudget')}</Label>
            <Input
              id="custom-monthly-token-budget"
              value={monthlyTokenBudget}
              onChange={e => setMonthlyTokenBudget(e.target.value)}
              placeholder="~30M"
              className="w-[140px] font-mono text-xs"
            />
          </div>
        )}
        <Button type="submit" size="sm" disabled={addCustom.isPending}>
          {addCustom.isPending ? t('keys.addingCustom') : addLabel}
        </Button>
      </form>
  )

  const errorLine = addCustom.isError ? (
    <p className="text-destructive text-xs mt-2">{(addCustom.error as Error).message}</p>
  ) : null

  return (
    <div>
      <p className="text-xs text-muted-foreground mb-3">{t('keys.addCustomDescription')}</p>
      {form}
      {contractHint && <p className="text-xs text-muted-foreground mt-2" data-testid="custom-contract-hint">{contractHint}</p>}
      {errorLine}
      {discoverOpen && (
        <DiscoverModelsDialog
          open={discoverOpen}
          onOpenChange={setDiscoverOpen}
          endpoint={{ baseUrl, apiKey: apiKey || undefined, groupLabel }}
          onRegistered={onAdded}
        />
      )}
    </div>
  )
}
