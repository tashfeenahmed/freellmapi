import type { AgentSetupBridge } from '../../../shared/agent-setup'

// Reading the preload bridge from window is a platform detail, not a page
// concern, and the page module may only export components.
export function desktopAgentBridge() {
  return (window as Window & { __FREEAPI_AGENT_SETUP__?: AgentSetupBridge }).__FREEAPI_AGENT_SETUP__
}
