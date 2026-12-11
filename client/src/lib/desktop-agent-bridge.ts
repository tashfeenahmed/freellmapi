import type { AgentSetupBridge } from '../../../shared/agent-setup'

export function desktopAgentBridge() {
  return (window as Window & { __FREEAPI_AGENT_SETUP__?: AgentSetupBridge }).__FREEAPI_AGENT_SETUP__
}
