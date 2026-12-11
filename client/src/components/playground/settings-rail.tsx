import { useState } from 'react'
import { ChevronsLeft, ChevronsRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { ModelCombobox, type ModelComboOption } from '@/components/model-combobox'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  SAMPLING_FIELDS,
  SAMPLING_RANGES,
  formatSamplingValue,
  samplingActiveCount,
  setSamplingEnabled,
  setSamplingValue,
  type SamplingField,
  type SamplingSettings,
} from '@/lib/playground-sampling'
import {
  DEFAULT_EFFORT,
  clampBudget,
  type ReasoningChoice,
  type ReasoningControl,
  type ReasoningEffort,
} from '@/lib/playground-reasoning'
import { useI18n } from '@/i18n'

// The Playground's right-hand settings rail: everything that shapes the NEXT
// request but is not the request itself — which model answers, the system
// prompt it answers under, and the sampling knobs.
//
// It mirrors the conversation sidebar on the other edge: same collapse-to-a-
// strip move, same width animation, same remembered open/closed choice (kept by
// the page). Collapsed it still says whether anything is set, so a temperature
// you dialled in last week cannot quietly steer today's answers from behind a
// closed rail.
//
// Deliberately dumb, like the sidebar: it owns no state, every change goes up
// to PlaygroundPage, which persists it.

const FIELD_LABEL_KEYS: Record<SamplingField, string> = {
  temperature: 'playground.temperature',
  topP: 'playground.topP',
  maxTokens: 'playground.maxTokens',
}

const EFFORT_LABEL_KEYS: Record<ReasoningEffort, string> = {
  none: 'playground.reasoningOff',
  low: 'playground.reasoningLow',
  medium: 'playground.reasoningMedium',
  high: 'playground.reasoningHigh',
}

// The open panel and the collapsed strip are stacked inside one container whose
// WIDTH animates; each keeps its own fixed width so the contents never reflow
// mid-move, and the idle one fades to `invisible` (out of the tab order too).
const LAYER =
  'absolute inset-y-0 end-0 flex flex-col transition-[opacity,visibility] duration-200 ease-out motion-reduce:transition-none'

export interface SettingsRailProps {
  open: boolean
  onToggle: () => void
  /** Model picker, moved here from the page header. */
  modelValue: string
  modelOptions: ModelComboOption[]
  onSelectModel: (value: string) => void
  /** Shown under the picker when no platform has an enabled key yet. */
  noModels: boolean
  /** Speech-to-text picker for the composer's mic (#playground dictation). */
  dictationValue: string
  dictationOptions: ModelComboOption[]
  onSelectDictation: (value: string) => void
  dictationUnavailableHint?: string
  systemPrompt: string
  onSystemPromptChange: (value: string) => void
  sampling: SamplingSettings
  onSamplingChange: (next: SamplingSettings) => void
  /** Reasoning knobs the picked model is known to honor (#2028), with its
   *  remembered choice; null when nothing is known and nothing is sent. */
  reasoning: { control: ReasoningControl; choice: ReasoningChoice } | null
  onReasoningChange: (next: ReasoningChoice) => void
  /** Look the question up with POST /v1/search before answering (#1174). */
  webSearch: boolean
  onWebSearchChange: (enabled: boolean) => void
  /** False until at least one search key is configured. */
  webSearchAvailable: boolean
  webSearchUnavailableHint?: string
  /** Enabled engines in failover order, e.g. "Tavily → Exa". */
  webSearchChain: string
}

function SamplingControlRow({
  field,
  settings,
  onChange,
}: {
  field: SamplingField
  settings: SamplingSettings
  onChange: (next: SamplingSettings) => void
}) {
  const { t } = useI18n()
  const range = SAMPLING_RANGES[field]
  const control = settings[field]
  const label = t(FIELD_LABEL_KEYS[field])

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <label
          htmlFor={`playground-sampling-${field}`}
          className={`flex-1 truncate text-xs font-medium transition-colors ${
            control.enabled ? '' : 'text-muted-foreground'
          }`}
        >
          {label}
        </label>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {control.enabled
            ? formatSamplingValue(field, control.value)
            : t('playground.samplingDefault')}
        </span>
        <Switch
          size="sm"
          aria-label={label}
          checked={control.enabled}
          onCheckedChange={enabled => onChange(setSamplingEnabled(settings, field, enabled))}
        />
      </div>
      {/* max_tokens is an unbounded integer in practice, so it gets a box; the
          two [0,1]-ish knobs get sliders you can sweep. A switched-off control
          stays on screen, disabled, so the rail does not jump as you toggle. */}
      {field === 'maxTokens' ? (
        <input
          id={`playground-sampling-${field}`}
          type="number"
          inputMode="numeric"
          min={range.min}
          max={range.max}
          step={range.step}
          disabled={!control.enabled}
          value={control.value}
          onChange={e => onChange(setSamplingValue(settings, field, Number(e.target.value)))}
          aria-label={label}
          className="h-8 w-full rounded-lg border border-input bg-transparent px-2.5 font-mono text-sm outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30"
        />
      ) : (
        <input
          id={`playground-sampling-${field}`}
          type="range"
          min={range.min}
          max={range.max}
          step={range.step}
          disabled={!control.enabled}
          value={control.value}
          onChange={e => onChange(setSamplingValue(settings, field, Number(e.target.value)))}
          aria-label={label}
          className="w-full cursor-pointer accent-primary disabled:cursor-not-allowed disabled:opacity-50"
        />
      )}
    </div>
  )
}

// Effort and thinking budget for the picked model (#2028). Built from the same
// pieces as the sampling section above: heading and hint, a labelled control,
// and a label / value / switch row over a number box for the budget. A model
// with no known support keeps the heading and says so in the hint, so the
// section does not jump in and out of the rail as you switch models.
function ReasoningSection({
  reasoning,
  onChange,
}: {
  reasoning: SettingsRailProps['reasoning']
  onChange: (next: ReasoningChoice) => void
}) {
  const { t } = useI18n()
  const budgetLabel = t('playground.thinkingBudget')
  const range = reasoning?.control.thinkingBudget
  const choice = reasoning?.choice
  const thinkingOff = choice?.effort === 'none'
  const [budgetDraft, setBudgetDraft] = useState<string | null>(null)

  return (
    <div className="space-y-3">
      <div className="space-y-0.5">
        <span className="block text-xs font-medium">{t('playground.reasoningHeading')}</span>
        <p className="text-[11px] leading-snug text-muted-foreground">
          {reasoning ? t('playground.reasoningHelp') : t('playground.reasoningUnsupported')}
        </p>
      </div>
      {reasoning && choice && (
        <>
          <div className="space-y-1.5">
            <span id="playground-reasoning-effort-label" className="block text-xs font-medium">
              {t('playground.reasoningEffort')}
            </span>
            <Select
              value={choice.effort}
              onValueChange={value => {
                if (value) onChange({ ...choice, effort: value as ReasoningEffort })
              }}
            >
              <SelectTrigger
                aria-labelledby="playground-reasoning-effort-label"
                className="h-8 w-full px-3 hover:bg-muted/50"
              >
                <SelectValue>{(value: string) => t(EFFORT_LABEL_KEYS[value as ReasoningEffort])}</SelectValue>
              </SelectTrigger>
              <SelectContent align="end" alignItemWithTrigger={false}>
                {reasoning.control.efforts.map(effort => (
                  <SelectItem key={effort} value={effort} label={t(EFFORT_LABEL_KEYS[effort])}>
                    {t(EFFORT_LABEL_KEYS[effort])}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {range && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <label
                  htmlFor="playground-thinking-budget"
                  className={`flex-1 truncate text-xs font-medium transition-colors ${
                    choice.budgetOn ? '' : 'text-muted-foreground'
                  }`}
                >
                  {budgetLabel}
                </label>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {choice.budgetOn ? choice.budget : t('playground.samplingDefault')}
                </span>
                <Switch
                  size="sm"
                  aria-label={budgetLabel}
                  checked={choice.budgetOn}
                  disabled={thinkingOff}
                  onCheckedChange={budgetOn => onChange({ ...choice, budgetOn })}
                />
              </div>
              <input
                id="playground-thinking-budget"
                type="number"
                inputMode="numeric"
                min={range.min}
                max={range.max}
                step={1}
                disabled={!choice.budgetOn}
                // A half-typed number ("4" on the way to 4096) may sit below the
                // model's minimum, so the box keeps its own text while typing
                // and only in-range values are saved; leaving it clamps.
                value={budgetDraft ?? String(choice.budget)}
                onChange={e => {
                  const text = e.target.value
                  setBudgetDraft(text)
                  const n = Number(text)
                  if (text !== '' && Number.isInteger(n) && n >= range.min && n <= range.max) {
                    onChange({ ...choice, budget: n })
                  }
                }}
                onBlur={() => {
                  if (budgetDraft !== null && budgetDraft.trim() !== '') {
                    onChange({ ...choice, budget: clampBudget(Number(budgetDraft), range) })
                  }
                  setBudgetDraft(null)
                }}
                aria-label={budgetLabel}
                className="h-8 w-full rounded-lg border border-input bg-transparent px-2.5 font-mono text-sm outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30"
              />
            </div>
          )}
        </>
      )}
    </div>
  )
}

export function SettingsRail({
  open,
  onToggle,
  modelValue,
  modelOptions,
  onSelectModel,
  dictationValue,
  dictationOptions,
  onSelectDictation,
  dictationUnavailableHint,
  noModels,
  systemPrompt,
  onSystemPromptChange,
  sampling,
  onSamplingChange,
  reasoning,
  onReasoningChange,
  webSearch,
  onWebSearchChange,
  webSearchAvailable,
  webSearchUnavailableHint,
  webSearchChain,
}: SettingsRailProps) {
  const { t } = useI18n()
  // Anything the collapsed strip should own up to: a system prompt riding on
  // every request, or a knob overriding the provider's default. Reasoning
  // counts once it is moved off the Playground's own starting point.
  const reasoningTweaked = reasoning !== null
    && (reasoning.choice.effort !== DEFAULT_EFFORT || reasoning.choice.budgetOn)
  const tweaked = samplingActiveCount(sampling) > 0 || reasoningTweaked || systemPrompt.trim().length > 0 || webSearch

  return (
    <div
      className={`relative shrink-0 overflow-hidden border-s bg-card transition-[width] duration-200 ease-out motion-reduce:transition-none ${
        open ? 'w-72' : 'w-11'
      }`}
    >
      <div
        className={`${LAYER} w-11 items-center gap-1 py-3 ${
          open ? 'invisible opacity-0' : 'visible opacity-100'
        }`}
      >
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onToggle}
          aria-label={t('playground.showSettings')}
          title={t('playground.showSettings')}
        >
          <ChevronsLeft className="size-4" />
        </Button>
        {tweaked && <span className="size-1.5 rounded-full bg-primary/70" />}
      </div>

      <div
        className={`${LAYER} w-72 ${open ? 'visible opacity-100' : 'invisible opacity-0'}`}
      >
        <div className="flex shrink-0 items-center gap-1 px-2.5 py-1">
          <span className="flex-1 truncate text-xs font-medium text-muted-foreground">
            {t('settings.title')}
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onToggle}
            aria-label={t('playground.hideSettings')}
            title={t('playground.hideSettings')}
          >
            <ChevronsRight className="size-4" />
          </Button>
        </div>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-3">
          <div className="space-y-1.5">
            <span className="block text-xs font-medium">{t('common.model')}</span>
            <ModelCombobox
              value={modelValue}
              options={modelOptions}
              onSelect={onSelectModel}
              ariaLabel={t('playground.selectModel')}
              placeholder={t('playground.searchModels')}
              emptyText={t('playground.noModelsFound')}
              align="end"
              triggerClassName="flex h-8 w-full items-center justify-between gap-2 whitespace-nowrap rounded-lg border border-input bg-transparent px-3 text-sm outline-none transition-colors hover:bg-muted/50 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
              footer={
                noModels ? (
                  // Models only appear once a platform has an enabled key. Without
                  // one, the list is just Auto/Fusion and looks broken — say why. (#269)
                  <div className="px-2 py-1.5 text-xs text-muted-foreground">{t('playground.noModels')}</div>
                ) : undefined
              }
            />
          </div>

          {/* Which speech-to-text model the mic uses. Auto lets the router pick
              among the transcription models that have a key; with none, the
              picker shows the same guidance as the mic. */}
          <div className="space-y-1.5">
            <span className="block text-xs font-medium">{t('playground.dictationModel')}</span>
            {dictationUnavailableHint ? (
              <p className="text-xs text-muted-foreground">{dictationUnavailableHint}</p>
            ) : (
              <ModelCombobox
                value={dictationValue}
                options={dictationOptions}
                onSelect={onSelectDictation}
                ariaLabel={t('playground.dictationModel')}
                placeholder={t('playground.searchModels')}
                emptyText={t('playground.noModelsFound')}
                align="end"
                triggerClassName="flex h-8 w-full items-center justify-between gap-2 whitespace-nowrap rounded-lg border border-input bg-transparent px-3 text-sm outline-none transition-colors hover:bg-muted/50 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30"
              />
            )}
          </div>

          {/* The system prompt textarea deliberately lives BELOW the composer in
              DOM order (the rail is the last column): `textarea` first-match
              selectors still land on the message box. */}
          <div className="space-y-1.5">
            <label htmlFor="playground-system-prompt" className="flex items-center gap-1.5 text-xs font-medium">
              {t('playground.systemPromptLabel')}
              {systemPrompt.trim() && <span className="size-1.5 rounded-full bg-primary/70" />}
            </label>
            <textarea
              id="playground-system-prompt"
              value={systemPrompt}
              onChange={e => onSystemPromptChange(e.target.value)}
              placeholder={t('playground.systemPromptPlaceholder')}
              rows={4}
              className="max-h-64 min-h-[88px] w-full resize-y rounded-lg border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring/50"
            />
          </div>

          <div className="space-y-3">
            <div className="space-y-0.5">
              <span className="block text-xs font-medium">{t('playground.samplingHeading')}</span>
              <p className="text-[11px] leading-snug text-muted-foreground">
                {t('playground.samplingHelp')}
              </p>
            </div>
            {SAMPLING_FIELDS.map(field => (
              <SamplingControlRow
                key={field}
                field={field}
                settings={sampling}
                onChange={onSamplingChange}
              />
            ))}
          </div>

          <ReasoningSection reasoning={reasoning} onChange={onReasoningChange} />

          <div className="space-y-2">
            <div className="space-y-0.5">
              <span className="block text-xs font-medium">{t('search.playgroundHeading')}</span>
              <p className="text-[11px] leading-snug text-muted-foreground">
                {webSearchAvailable ? t('search.playgroundHelp') : webSearchUnavailableHint ?? t('search.playgroundNoKeys')}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <label htmlFor="playground-web-search" className="flex-1 text-xs">
                {t('search.playgroundToggle')}
              </label>
              <Switch
                id="playground-web-search"
                size="sm"
                checked={webSearch && webSearchAvailable}
                onCheckedChange={onWebSearchChange}
                disabled={!webSearchAvailable}
              />
            </div>
            {webSearchAvailable && webSearchChain && (
              <p className="text-[11px] text-muted-foreground">
                {t('search.playgroundEngines', { chain: webSearchChain })}
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
