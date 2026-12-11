import { describe, expect, it } from 'vitest'
import { editorUrl, folderName, workspaceLabel } from './workspace'

const t = (key: string) => key

describe('workspace helpers', () => {
  it('builds VS Code links for Windows and POSIX folders', () => {
    expect(editorUrl('C:\\Users\\me\\notes\\', 'src/list.md')).toBe('vscode://file/C:/Users/me/notes/src/list.md')
    expect(editorUrl('/home/me/repo', 'a b.ts')).toBe('vscode://file/home/me/repo/a b.ts')
  })

  it('labels a session by branch, folder or chat', () => {
    expect(workspaceLabel({ kind: 'worktree', branch: 'agent/x', worktreePath: 'D:/wt' }, t)).toBe('agent/x')
    expect(workspaceLabel({ kind: 'folder', branch: '', worktreePath: 'D:\\notes\\plain' }, t)).toBe('plain')
    expect(workspaceLabel({ kind: 'chat', branch: '', worktreePath: '' }, t)).toBe('workbench.chatOnly')
    expect(folderName('/a/b/')).toBe('b')
  })
})
