// The server explains a just-added key that has no usable models (#438) with
// `notice` (English text) plus `noticeCode`/`noticeParams`. The dashboard shows
// the translation for the code, and falls back to the English text for a code
// this build does not know yet (t() echoes an unknown key back).

export interface KeyNotice {
  notice?: string | null
  noticeCode?: string
  noticeParams?: Record<string, string>
}

type Translate = (key: string, vars?: Record<string, string | number>) => string

export function noticeText(data: KeyNotice | undefined, t: Translate): string | null {
  if (!data) return null
  if (data.noticeCode) {
    const key = `keys.notice.${data.noticeCode}`
    const translated = t(key, data.noticeParams)
    if (translated !== key) return translated
  }
  return data.notice ?? null
}
