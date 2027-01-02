import { describe, expect, it } from 'vitest'
import type { AgentSessionDetail } from '@/lib/agent-api'
import { transcriptFileName, transcriptMarkdown } from './export-transcript'

describe('transcriptMarkdown', () => {
  it('writes prompts, replies, tool calls and shortened results', () => {
    const session = {
      title: 'Fix the cart', model: 'auto', repoPath: 'D:/repo', branch: 'agent/fix-the-cart', worktreePath: 'D:/wt',
      messages: [
        { role: 'user', content: 'Fix the cart' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'a', type: 'function', function: { name: 'read_file', arguments: '{"path":"cart.js"}' } }] },
        { role: 'tool', tool_call_id: 'a', name: 'read_file', content: 'x'.repeat(2500) },
        { role: 'assistant', content: 'Fixed it.' },
      ],
    } as unknown as AgentSessionDetail
    const md = transcriptMarkdown(session, new Date('2026-12-11T00:00:00Z'))
    expect(md).toContain('# Fix the cart')
    expect(md).toContain('- Where: D:/repo (agent/fix-the-cart)')
    expect(md).toContain('## You\n\nFix the cart')
    expect(md).toContain('- `read_file` {"path":"cart.js"}')
    expect(md).toContain('[… 500 more characters]')
    expect(md).toContain('## Agent\n\nFixed it.')
    expect(transcriptFileName('Fix the cart!')).toBe('fix-the-cart.md')
  })
})
