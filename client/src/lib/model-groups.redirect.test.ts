import { describe, expect, it } from 'vitest'
import { buildModelOptions, type PickerEntry } from './model-groups'

const google: PickerEntry = {
  modelId: 'gemini-3.5-flash', displayName: 'Gemini 3.5 Flash', platform: 'google',
  groupKey: 'g35', effectiveModelId: 'gemini-3.6-flash',
} as PickerEntry
const other = { ...google, platform: 'openrouter', effectiveModelId: undefined } as PickerEntry

describe('redirected model labels (#2622)', () => {
  it('names the real target when only the redirecting provider serves the model', () => {
    expect(buildModelOptions([google], true)[0].label).toBe('Gemini 3.5 Flash (→ gemini-3.6-flash)')
  })
  it('keeps the plain name when another provider serves the model too, in either order', () => {
    expect(buildModelOptions([google, other], true)[0].label).toBe('Gemini 3.5 Flash')
    expect(buildModelOptions([other, google], true)[0].label).toBe('Gemini 3.5 Flash')
  })
})
