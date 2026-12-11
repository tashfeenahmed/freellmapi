export interface MediaModel {
  id: number
  platform: string
  modelId: string
  displayName: string
  modality: 'image' | 'video' | 'audio' | 'transcription'
  enabled: boolean
  quotaLabel: string
  keyCount: number
  isCustom?: boolean
}

export interface MediaGroup {
  label: string
  slug: string
  members: MediaModel[]
}

// Consolidate media rows into logical models — the same idea the chat Models page
// uses (one logical model, several providers underneath). Group by displayName so
// e.g. "FLUX.1 [schnell]" served by nvidia + cloudflare + siliconflow is one row.
export function groupMedia(models: MediaModel[]): MediaGroup[] {
  const map = new Map<string, MediaModel[]>()
  for (const m of models) {
    const arr = map.get(m.displayName)
    if (arr) arr.push(m)
    else map.set(m.displayName, [m])
  }
  return [...map.entries()]
    .map(([label, members]) => ({ label, slug: encodeURIComponent(label), members }))
    .sort((a, b) => a.label.localeCompare(b.label))
}
