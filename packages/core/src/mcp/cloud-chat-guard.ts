import { cloudLink, cloudLinks, HIDDEN_FROM_AGENTS, hiddenFromAgents, patchCloudLink } from '../cloud/cloud-led.js';
import { findThreadByRef } from '../store/thread-store.js';
import { callerIsLeadAgent } from './lead-memory-tool.js';

/**
 * Sideboard's tools on a chat the cloud runs (docs/system/self-hosted-cloud.md
 * §26.3, §26.5 C2). The Lead and other agents are refused one an outside
 * assistant started (or of unknown origin): every tool that names it. A send
 * that is allowed records who made it, which goes up with the message. An
 * outside app keeps what it had (§26.8); its sends are recorded as an assistant's.
 */
export function cloudChatGuard(caller: { external: boolean; orchestratorId: () => string | undefined }) {
  return (tool: string, args: unknown): string | null => {
    const ref = (args as { ref?: unknown } | null)?.ref;
    if (typeof ref !== 'string' || !ref || Object.keys(cloudLinks()).length === 0) return null;
    const thread = findThreadByRef(ref);
    if (!thread || !cloudLink(thread.id)) return null;
    if (!caller.external && hiddenFromAgents(thread.id)) return HIDDEN_FROM_AGENTS;
    if (tool === 'send_to_chat') patchCloudLink(thread.id, { nextBy: caller.external ? 'assistant' : callerIsLeadAgent(caller.orchestratorId()) ? 'lead' : 'unknown' });
    return null;
  };
}
