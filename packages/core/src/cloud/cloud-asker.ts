import { callerIsLeadAgent } from '../mcp/lead-memory-tool.js';
import type { AskedBy } from './asked-by.js';

/**
 * Who an agent-RPC cloud request came from (docs/system/self-hosted-cloud.md
 * §26.8), decided by the desktop: an outside app, the verified Lead, or unknown.
 * Never the person: their own requests do not come over agent RPC.
 */
export type CloudAsker = { outside?: boolean; lead?: string | null };

export function askedByAgent(asker: unknown): AskedBy {
  const a = (asker ?? {}) as CloudAsker;
  if (a.outside) return 'assistant';
  return typeof a.lead === 'string' && callerIsLeadAgent(a.lead) ? 'lead' : 'unknown';
}
