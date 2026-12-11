import type { AgentSession } from '@/lib/agent-api'

type Translate = (key: string, params?: Record<string, string | number>) => string

/** A session working directly in a plain folder (no branch, nothing to commit). */
export function isFolderSession(session: Pick<AgentSession, 'kind'>): boolean {
  return session.kind === 'folder'
}

/** The last segment of a path, on either separator. */
export function folderName(fullPath: string): string {
  return fullPath.split(/[\\/]/).filter(Boolean).pop() ?? fullPath
}

/** Where a session works, in a word: its branch, its folder, or a chat. */
export function workspaceLabel(session: Pick<AgentSession, 'kind' | 'branch' | 'worktreePath'>, t: Translate): string {
  if (session.branch) return session.branch
  if (isFolderSession(session)) return folderName(session.worktreePath)
  return t('workbench.chatOnly')
}

/** A link that opens a file in VS Code, from the session's folder and a path inside it. */
export function editorUrl(root: string, rel: string): string {
  const full = `${root.replace(/[\\/]+$/, '')}/${rel}`.replace(/\\/g, '/')
  // vscode://file/C:/x or vscode://file/home/x: the path's own leading slash is the separator.
  return `vscode://file/${full.replace(/^\/+/, '')}`
}
