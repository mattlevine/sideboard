import { cloudLink, cloudLinks, HIDDEN_FROM_AGENTS, hiddenFromAgents, patchCloudLink } from '../cloud/cloud-led.js';
import { getCommandAutomation } from '../store/command-automations.js';
import { getSchedule } from '../store/schedules.js';
import { findThreadByRef, listThreads } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import { callerIsLeadAgent } from './lead-memory-tool.js';

/** Arguments that name a chat, in any tool. A new tool that names one uses one of these. */
const CHAT_ARGS = ['ref', 'chatId', 'threadId', 'thread_id', 'parentChatId', 'parentThreadId', 'to'];
/** A plan step's refs name a chat only for these kinds; otherwise they are PR or issue numbers. */
const STEP_ARGS = [
  ['waitsOnRef', 'waitsOnKind'],
  ['subjectRef', 'subjectKind'],
] as const;
/** Their `id` is a schedule, which names the chat it sends to. */
const SCHEDULE_TOOLS = new Set(['run_schedule', 'update_schedule', 'delete_schedule']);
/** Act on every chat of the workspace named. */
const WORKSPACE_TOOLS = new Set(['archive_workspace', 'restore_workspace']);
/** Their `ref` is a ticket, PR or branch, not a chat. */
const NOT_A_CHAT = new Set(['start_board_card']);
const SENDS = new Set(['send_to_chat', 'send_to_peer']);

function named(tool: string, args: Record<string, unknown>): Thread[] {
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
  const refs = CHAT_ARGS.filter((key) => !(key === 'ref' && NOT_A_CHAT.has(tool))).map((key) => text(args[key]));
  for (const [ref, kind] of STEP_ARGS) if (args[kind] === 'workspace' || args[kind] === 'orchestration') refs.push(text(args[ref]));
  if (SCHEDULE_TOOLS.has(tool) && text(args.id)) refs.push((getSchedule(text(args.id)) ?? getCommandAutomation(text(args.id)))?.threadId ?? '');
  const threads = refs.flatMap((ref) => {
    const thread = ref ? findThreadByRef(ref) : null;
    return thread ? [thread] : [];
  });
  // A cloud chat by its cloud ids.
  if (args.workspaceId) {
    for (const [id, link] of Object.entries(cloudLinks())) {
      const thread = link.workspaceId === args.workspaceId && link.chatId === args.chatId ? findThreadByRef(id) : null;
      if (thread) threads.push(thread);
    }
  }
  if (!WORKSPACE_TOOLS.has(tool)) return threads;
  const paths = new Set(threads.map((t) => t.worktreePath));
  return listThreads({ includeArchived: true }).filter((t) => paths.has(t.worktreePath));
}

/**
 * Sideboard's tools on a chat the cloud runs (docs/system/self-hosted-cloud.md
 * §26.3, §26.5 C2). The Lead and other agents are refused one an outside
 * assistant started (or of unknown origin): every tool that names it, by any
 * argument. A send that is allowed records who made it, which goes up with the
 * message. An outside app keeps what it had (§26.8); its sends are recorded as
 * an assistant's.
 */
export function cloudChatGuard(caller: { external: boolean; orchestratorId: () => string | undefined }) {
  return (tool: string, args: unknown): string | null => {
    if (!args || typeof args !== 'object' || Object.keys(cloudLinks()).length === 0) return null;
    const threads = named(tool, args as Record<string, unknown>).filter((t) => cloudLink(t.id));
    if (!caller.external && threads.some((t) => hiddenFromAgents(t.id))) return HIDDEN_FROM_AGENTS;
    const [to] = threads;
    if (to && SENDS.has(tool)) patchCloudLink(to.id, { nextBy: caller.external ? 'assistant' : callerIsLeadAgent(caller.orchestratorId()) ? 'lead' : 'unknown' });
    return null;
  };
}
