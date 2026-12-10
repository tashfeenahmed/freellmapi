import type { SeedMessage } from '@/lib/agent-api'

// Turning a Playground transcript into the messages a new workbench session
// starts from. Limits match the server's (routes/agent.ts).

export const MAX_SEED_MESSAGES = 400
const MAX_SEED_CHARS = 100_000

/** The parts of a Playground message the handover uses. */
export interface HandoffMessage {
  role: 'user' | 'assistant'
  content: string
  images?: string[]
  isError?: boolean
  streaming?: boolean
}

/**
 * The conversation as seed messages: error bubbles, unfinished replies and
 * empty turns dropped, images replaced by a note (the agent cannot see them),
 * over-long turns cut, and only the newest MAX_SEED_MESSAGES kept.
 */
export function seedFromChat(messages: HandoffMessage[]): SeedMessage[] {
  const seed: SeedMessage[] = []
  for (const m of messages) {
    if (m.isError || m.streaming) continue
    let content = m.content.trim()
    const images = m.images?.length ?? 0
    if (images) content += `${content ? '\n\n' : ''}[${images === 1 ? 'An image was' : `${images} images were`} attached here in the Playground; the agent cannot see it.]`
    if (!content) continue
    if (content.length > MAX_SEED_CHARS) content = `${content.slice(0, MAX_SEED_CHARS - 40)}\n[... cut for length]`
    seed.push({ role: m.role, content })
  }
  return seed.slice(-MAX_SEED_MESSAGES)
}
