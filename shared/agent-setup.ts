// The renderer can select a catalog entry. The desktop process owns credentials,
// destination paths and terminal commands.
export const terminalAgents = ['codex', 'goose', 'kilo', 'crush', 'mimo'] as const;
export type TerminalAgent = typeof terminalAgents[number];
export function isTerminalAgent(id: string): id is TerminalAgent {
  return terminalAgents.some(agent => agent === id);
}

export interface SetupFile { path: string; changed?: boolean; backupPath?: string }
export type SetupError = 'gateway' | 'catalog' | 'permission' | 'config' | 'missing' | 'terminal';
/** `connected`: the agent's own settings name FreeLLMAPI right now, so undo has something to do. */
export type SetupResult = { ok: true; files: SetupFile[]; connected?: boolean } | { ok: false; error: SetupError };
export interface AgentSetupBridge {
  details(id: string): Promise<SetupResult>;
  connect(id: string): Promise<SetupResult>;
  launch(id: string): Promise<SetupResult>;
  /** Codex only: take FreeLLMAPI back out of its settings. */
  undo(id: string): Promise<SetupResult>;
}
