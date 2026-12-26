import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { getUnifiedApiKey, setSetting } from '../db/index.js';
import { isSameMachineRequest } from '../lib/local-request.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { decideAgentLink, pollAgentLink, startAgentLink, viewAgentLink } from '../services/agent-link.js';
import { MCP_ENABLED_SETTING } from './mcp.js';

// Link an agent running on this computer (services/agent-link.ts has the flow).
export const agentLinkRouter = Router();

function sameMachineOnly(req: Request, res: Response, next: NextFunction): void {
  if (isSameMachineRequest(req)) {
    next();
    return;
  }
  res.status(403).json({
    error: {
      message: 'Agents can only be linked from the computer that runs FreeLLMAPI. ' +
        'Elsewhere, run "npx freellmapi mcp-login" and enter the unified API key from the Keys page.',
      type: 'agent_link_not_local',
    },
  });
}

agentLinkRouter.post('/start', sameMachineOnly, (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(201).json(startAgentLink(req.body?.client));
});

const pollSchema = z.object({ id: z.string().min(1).max(64), secret: z.string().min(1).max(128) });

agentLinkRouter.post('/poll', sameMachineOnly, (req: Request, res: Response) => {
  const parsed = pollSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'id and secret are required', type: 'invalid_request_error' } });
    return;
  }
  const status = pollAgentLink(parsed.data.id, parsed.data.secret);
  res.setHeader('Cache-Control', 'no-store');
  res.json(status === 'approved' ? { status, apiKey: getUnifiedApiKey() } : { status });
});

const notFound = (res: Response) => res.status(404).json({
  error: { message: 'This link request expired or was already used. Ask your agent to start again.', type: 'agent_link_expired' },
});

agentLinkRouter.get('/:id', requireAuth, (req: Request, res: Response) => {
  const view = viewAgentLink(String(req.params.id));
  if (!view) { notFound(res); return; }
  res.json(view);
});

agentLinkRouter.post('/:id/approve', requireAuth, (req: Request, res: Response) => {
  if (!decideAgentLink(String(req.params.id), true)) { notFound(res); return; }
  // The linked agent reads router state over /mcp, which new installs start
  // with off (#925). The approval page says that approving turns it on.
  setSetting(MCP_ENABLED_SETTING, '1');
  res.json({ status: 'approved' });
});

agentLinkRouter.post('/:id/deny', requireAuth, (req: Request, res: Response) => {
  if (!decideAgentLink(String(req.params.id), false)) { notFound(res); return; }
  res.json({ status: 'denied' });
});
