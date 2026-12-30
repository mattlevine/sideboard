import type { MacAssistantsStatus } from './mac-assistants.js';
import type { CloudApprovalView } from './client/approval-view.js';
import type { LockResult } from './client/client-state.js';
import type { CloudMcpAsk, CloudNotice, openCloudCards } from './client/mcp-asks.js';
import type { HeldMessage } from './mac-queue.js';
import type { ConnectionShareView } from './mac-connectors.js';
import type { McpShareView } from './mac-mcp-share.js';

/** What the desktop knows of its cloud host (mac-agent.ts), as Needs you and Settings → Cloud read it. */
export type MacCloudStatus = {
  configured: boolean;
  deviceId: string | null;
  online: boolean;
  role: string | null;
  hold: boolean;
  view: CloudApprovalView;
  error: string | null;
  /** `sprites`: the Mac's half of Lock on a Sprites stack (cli/sprites-mac.ts), or why it did not finish. */
  lock: (LockResult & { text: string[]; sprites?: string }) | null;
  /** For Needs you: open `mcp-write` asks from cloud workspaces (S3), and the host's notices (budgets, caps). */
  asks: CloudMcpAsk[];
  notices: CloudNotice[];
  signIns: ReturnType<typeof openCloudCards>['signIns']; // SL2: services the host asks the person to sign in to
  queued: HeldMessage[]; lead: import('./lead/mac-lead.js').LeadView[]; // C10: messages that wait for a yes here; F11: who leads what
  askToCopy: boolean | 'idle'; copyingNotice: boolean; // copying never started or declined, or idle workspaces never asked about; an agent turned it on, not yet seen
  mcpShare: McpShareView; // §23: each MCP server's row, and the one-time notice
  connections: ConnectionShareView; // §28: each connected token's row, and its notice
} & MacAssistantsStatus;
