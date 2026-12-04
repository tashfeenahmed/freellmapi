import { describe, expect, it } from 'vitest'
import en from '@/i18n/locales/en.json'
import es from '@/i18n/locales/es.json'
import { noticeText } from './key-notice-text'

type Dict = Record<string, unknown>

function translator(dict: Dict) {
  return (key: string, vars?: Record<string, string | number>): string => {
    const value = key.split('.').reduce<unknown>((o, k) => (o as Dict | undefined)?.[k], dict)
    if (typeof value !== 'string') return key
    return value.replace(/\{(\w+)\}/g, (m, name: string) => (vars && name in vars ? String(vars[name]) : m))
  }
}

const notice = {
  notice: 'Key saved, but no lucidity models are in your current catalog yet.',
  noticeCode: 'freeNoModelsCustom',
  noticeParams: { platform: 'lucidity', baseUrl: 'https://composite.lucidity.sh/v1' },
}

describe('noticeText', () => {
  it('translates the notice from its code and params', () => {
    const text = noticeText(notice, translator(es as Dict))
    expect(text).toMatch(/^Clave guardada, pero tu catálogo actual aún no tiene modelos de lucidity\./)
    expect(text).toContain('https://composite.lucidity.sh/v1')
    expect(text).not.toMatch(/\{\w+\}/)
  })

  it('falls back to the English text for a code this build does not know', () => {
    expect(noticeText({ ...notice, noticeCode: 'somethingNew' }, translator(es as Dict))).toBe(notice.notice)
  })

  it('uses the plain text when the server sends no code, and nothing when there is no notice', () => {
    expect(noticeText({ notice: 'plain' }, translator(en as Dict))).toBe('plain')
    expect(noticeText({}, translator(en as Dict))).toBeNull()
    expect(noticeText(undefined, translator(en as Dict))).toBeNull()
  })

  it('has every notice code in English and Spanish', () => {
    const codes = ['searchEngineOff', 'discoveryAuto', 'discoveryManual', 'premiumNoModels',
      'premiumNoModelsCustom', 'freeNoModels', 'freeNoModelsCustom']
    for (const dict of [en, es]) {
      expect(Object.keys((dict as { keys: { notice: Dict } }).keys.notice).sort()).toEqual([...codes].sort())
    }
  })
})
