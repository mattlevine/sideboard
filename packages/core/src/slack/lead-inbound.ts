import type { AgentKind, Thread } from '../types/thread.js';
import { ensureLead, ensureSlackCoordinator, findSlackCoordinator } from '../store/global-workspace.js';
import { resolveLeadAgent } from '../store/lead-agent.js';
import { clearSlackReplyTarget } from './reply-target.js';
import type { SlackInboundMessage } from './socket-mode.js';

/**
 * Which chat handles a Slack message from the person who connected Slack on
 * this Mac (`isInboundForThisDesktop`). DMs go to the person's lead (Next 5).
 * A channel @mention keeps its own Slack coordinator: that reply is public,
 * and the lead's memory is private.
 *
 * For the lead: queue behind work it is already doing (never interrupt), and
 * drop the Slack reply target after the reply, so the lead's later desktop
 * turns are not relayed to Slack.
 */
export function slackInboundChat(msg: SlackInboundMessage, userId: string, agent: AgentKind) {
  const toLead = msg.kind !== 'mention';
  return {
    toLead,
    open: (forceNew = false): Thread =>
      toLead
        ? ensureLead()
        : ensureSlackCoordinator(msg.teamId, userId, agent, forceNew ? { forceNew: true } : undefined),
    live: (): Thread | null | undefined =>
      toLead ? resolveLeadAgent() : findSlackCoordinator(msg.teamId, userId),
    sendOpts: toLead ? ({ followUp: 'queue' } as const) : undefined,
  };
}

/** After a DM handled by the lead: forget its Slack reply target. */
export function releaseLeadSlackTarget(msg: SlackInboundMessage): void {
  if (msg.kind === 'mention') return;
  const lead = resolveLeadAgent();
  if (lead) clearSlackReplyTarget(lead.id);
}
