// Per-model network route (#1947). NULL/absent = inherit: the key's proxy, then
// the platform switch, then the global proxy, then direct.
export type ModelEgressMode = 'inherit' | 'direct' | 'proxy'

export interface ModelEgress {
  mode: 'direct' | 'proxy'
  proxyUrl?: string | null
}

export function egressMode(egress: ModelEgress | null | undefined): ModelEgressMode {
  return egress?.mode ?? 'inherit'
}

/** Host:port of a proxy URL for compact display; the raw value if unparsable. */
export function proxyHost(url: string | null | undefined): string {
  if (!url) return ''
  try { return new URL(url).host } catch { return url }
}
