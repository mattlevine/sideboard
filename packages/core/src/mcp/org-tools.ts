import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  buildFleet,
  findFleetOrchestrator,
  fleetOwnerOf,
  orchestratorDisplayName,
  type FleetOrchestrator,
} from '../orchestrator/fleet.js';
import { PEER_NOTE_MAX_CHARS, sendPeerNote, type PeerNoteResult } from '../orchestrator/peer-notes.js';
import type { Thread } from '../types/thread.js';
import { mcpJson } from './issue-list.js';

export type OrgToolDeps = {
  getThreads(includeArchived: boolean): Thread[];
  /** `SIDEBOARD_ORCHESTRATOR_THREAD_ID` of the calling orchestrator. */
  callerId?: string;
  note?(input: { fromId: string | undefined; to: string; message: string }): PeerNoteResult | Promise<PeerNoteResult>;
};

type FleetJson = {
  id: string;
  name: string;
  title: string;
  goal: string;
  status: string;
  urgency: string;
  blockedReason?: string;
  /** This is the calling orchestrator. */
  you?: true;
  pendingNotes?: number;
  link: string;
  continuedChain?: string[];
  rollup: FleetOrchestrator['rollup'];
  workspaces?: Array<{
    id: string;
    title: string;
    status: string;
    urgency: string;
    blockedReason?: string;
    chats: number;
    link: string;
  }>;
};

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export function fleetJson(
  fleet: readonly FleetOrchestrator[],
  opts?: { includeWorkspaces?: boolean; callerId?: string },
): FleetJson[] {
  const withWs = opts?.includeWorkspaces !== false;
  const callerId = opts?.callerId?.trim();
  return fleet.map((n) => ({
    id: n.id,
    name: orchestratorDisplayName(n),
    title: n.title,
    goal: clip(n.goal, 160),
    status: n.status,
    urgency: n.urgency,
    ...(n.blockedReason ? { blockedReason: clip(n.blockedReason, 200) } : {}),
    ...(callerId && n.chainIds.includes(callerId) ? { you: true as const } : {}),
    ...(n.pendingNotes ? { pendingNotes: n.pendingNotes } : {}),
    link: `sideboard://chat/${n.id}`,
    ...(n.chainIds.length > 1 ? { continuedChain: n.chainIds } : {}),
    rollup: n.rollup,
    ...(withWs
      ? {
          workspaces: n.workspaces.map((w) => ({
            id: w.id,
            title: w.title,
            status: w.status,
            urgency: w.urgency,
            ...(w.blockedReason ? { blockedReason: clip(w.blockedReason, 200) } : {}),
            chats: w.chatIds.length,
            link: `sideboard://chat/${w.id}`,
          })),
        }
      : {}),
  }));
}

/**
 * `ownedBy` for a send_to_chat result: the orchestrator that owns `targetId`
 * when that is not the caller (a peer's workspace, or a peer orchestrator
 * itself). Null when the caller owns it, nobody does, or the caller is unknown.
 */
export function sendToChatOwnedBy(
  threads: readonly Thread[],
  callerId: string | undefined,
  targetId: string,
): { id: string; title: string } | null {
  const caller = callerId?.trim();
  if (!caller) return null;
  const fleet = buildFleet(threads);
  const owner = fleetOwnerOf(fleet, targetId);
  if (!owner || owner.chainIds.includes(caller)) return null;
  return { id: owner.id, title: orchestratorDisplayName(owner) };
}

/** Orchestration-profile only: list_org + note_orchestrator. Worktree agents never get these. */
export function registerOrgTools(server: McpServer, deps: OrgToolDeps): void {
  server.tool(
    'list_org',
    `The whole fleet in one call: every orchestrator side by side (peers — none reports to another), each with its goal, status, urgency (blocked > running > idle; a failed chat counts as blocked), blockedReason, pendingNotes, and the workspaces it owns. "you": true marks this chat. Quota continuations are collapsed into one orchestrator (continuedChain lists the ids; id is the live tip). Call it fresh for every "what's going on?" — state from earlier turns is stale. A workspace belongs to the orchestrator it is listed under: do not steer another orchestrator's workspaces; note_orchestrator its owner instead. orchestratorId limits to one orchestrator; includeWorkspaces=false returns orchestrators only.`,
    {
      orchestratorId: z.string().optional().describe('Orchestrator chat id; omit for the whole fleet.'),
      rootId: z.string().optional().describe('Legacy alias for orchestratorId.'),
      includeWorkspaces: z.boolean().optional().describe('Default true.'),
    },
    async ({ orchestratorId, rootId, includeWorkspaces }) => {
      const fleet = buildFleet(deps.getThreads(true));
      const want = orchestratorId?.trim() || rootId?.trim();
      let scope: readonly FleetOrchestrator[] = fleet;
      if (want) {
        const hit = findFleetOrchestrator(fleet, want);
        if (!hit) {
          return { content: [{ type: 'text', text: `Not a live orchestrator: ${want}` }], isError: true };
        }
        scope = [hit];
      }
      return mcpJson({ fleet: fleetJson(scope, { includeWorkspaces, callerId: deps.callerId }) });
    },
  );

  server.tool(
    'note_orchestrator',
    `Leave a short note for another orchestrator — information only. It never starts, steers, or queues a turn: Sideboard stores it and shows it in that orchestrator's next turn (tagged with you and a link), and the user sees it in that chat. Use it to coordinate across goals (a shared file, a PR that touches their workspace, a heads-up). Do not wake or steer another orchestrator with send_to_chat unless the user asks. Refuses notes to yourself, to archived chats, and to workspace chats. Identical pending notes are merged. Max ${PEER_NOTE_MAX_CHARS} characters.`,
    {
      to: z.string().describe('Orchestrator chat id (from list_org).'),
      message: z.string().describe('The note. Plain and specific; link chats or PRs for detail.'),
    },
    async ({ to, message }) => {
      const note = deps.note ?? sendPeerNote;
      const result = await note({ fromId: deps.callerId, to, message });
      if (!result.ok) return { content: [{ type: 'text', text: result.error }], isError: true };
      return mcpJson({
        ok: true,
        noteId: result.noteId,
        to: result.to,
        deduped: result.deduped,
        pending: result.pending,
        delivery: 'Shown in their next turn. This did not start a turn.',
      });
    },
  );
}
