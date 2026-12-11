/**
 * Orchestrator mode for a chat in another app (Claude, Codex) that runs the
 * Sideboard MCP server from its own config. Opt-in: `run_as_orchestrator`.
 *
 * The orchestrator is a normal orchestration chat in Sideboard (org chart,
 * ownership, cap, ownedBy, peer notes) marked with `Thread.externalHost`.
 * Sideboard never runs a turn for it (Orchestrator.drainQueue skips it), so
 * its queue — child wakes, messages typed to it in Sideboard — is held and
 * handed to the outside chat on that chat's next Sideboard tool call.
 *
 * Identity: one user-level MCP config serves every outside chat, so env in
 * that config cannot tell chats apart. Claude Code starts one server per chat
 * and passes CLAUDE_CODE_SESSION_ID (same after --resume, new for a fork), so
 * a resumed chat gets its orchestrator back by itself. Codex passes no chat
 * id and may share one server between threads, so there the binding is per
 * server process and every result says which orchestrator it acts as.
 * See docs/system/agent-orchestration.md ("Orchestrators run from another app").
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { orchestratorDisplayName } from '../orchestrator/fleet.js';
import { PEER_NOTE_MAX_CHARS, takePeerNotesForTurn } from '../orchestrator/peer-notes.js';
import { isOrchestratorThread } from '../store/global-workspace.js';
import type { ExternalOrchestratorHost } from '../types/external-host.js';
import type { AgentKind, Thread } from '../types/thread.js';
import { orchChildWorkspaceCount } from './create-orch-child.js';
import { mcpJson } from './issue-list.js';

export type OutsideOrchestratorDeps = {
  getThread(id: string): Thread | null | undefined;
  getThreads(includeArchived: boolean): Thread[];
  createChat(opts: { title?: string; sourceRef: string; agent?: AgentKind }): Thread;
  update(id: string, patch: Partial<Thread>): void;
  /** Run `fn` under the thread's store lock (queue reads and clears). */
  withLock<T>(id: string, fn: () => Promise<T>): Promise<T>;
  archive(id: string): Promise<unknown> | unknown;
  note(input: { fromId: string; to: string; message: string }): Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  /** Settings → Advanced → Max orchestration threads. */
  cap(): number;
  pidAlive(pid: number): boolean;
  clientName(): string | undefined;
  env?: NodeJS.ProcessEnv;
  pid?: number;
  now?(): string;
};

const TOUCH_EVERY_MS = 30_000;
const HELD_ITEM_MAX = 1_500;
/** Held items handed over per tool result; the rest stay queued for the next call (results are not re-clipped). */
const HELD_ITEMS_PER_RESULT = 8;

/** "Claude" / "Codex" / the client's own name, and the agent kind for the chat's icon. */
export function outsideHostLabel(clientName: string | undefined): { label: string; agent?: AgentKind } {
  const name = (clientName ?? '').toLowerCase();
  if (name.includes('claude')) return { label: 'Claude', agent: 'claude' };
  if (name.includes('codex')) return { label: 'Codex', agent: 'codex' };
  if (name.includes('cursor')) return { label: 'Cursor', agent: 'cursor' };
  if (name.includes('opencode')) return { label: 'OpenCode', agent: 'opencode' };
  return { label: clientName?.trim() || 'another app' };
}

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export class OutsideOrchestrator {
  private boundId: string | null = null;
  private autoTried = false;
  private lastTouch = 0;

  constructor(private readonly deps: OutsideOrchestratorDeps) {}

  private env(): NodeJS.ProcessEnv {
    return this.deps.env ?? process.env;
  }
  private pid(): number {
    return this.deps.pid ?? process.pid;
  }
  private now(): string {
    return this.deps.now?.() ?? new Date().toISOString();
  }

  /** The app's id for the calling chat, when it gives one. */
  sessionKey(): string | null {
    return this.env().CLAUDE_CODE_SESSION_ID?.trim() || null;
  }

  /** Orchestrator this chat runs, if any. A resumed Claude chat rebinds on first use. */
  currentId(): string | undefined {
    if (this.boundId) {
      const t = this.deps.getThread(this.boundId);
      if (!t || t.status === 'archived' || !t.externalHost) this.boundId = null;
      else if (this.sessionKey() && t.externalHost.sessionKey && t.externalHost.sessionKey !== this.sessionKey()) {
        // Another chat took it over (takeover: true). This one is a viewer again.
        this.boundId = null;
      }
    }
    if (!this.boundId && !this.autoTried) {
      this.autoTried = true;
      const key = this.sessionKey();
      if (key) {
        const mine = this.deps
          .getThreads(false)
          .find((t) => t.status !== 'archived' && t.externalHost?.sessionKey === key);
        if (mine) {
          this.boundId = mine.id;
          this.touch(true);
        }
      }
    }
    return this.boundId ?? undefined;
  }

  /**
   * The other chat that holds `t`, if any. A chat id from the app is proof:
   * a different id is another chat (a fork carries the id in its transcript)
   * whether or not that chat is running now. With no chat id (Codex), a live
   * server process that is not this one is the only signal.
   */
  private heldByAnotherChat(t: Thread): ExternalOrchestratorHost | null {
    const ext = t.externalHost;
    if (!ext) return null;
    const key = this.sessionKey();
    if (ext.sessionKey) return ext.sessionKey === key ? null : ext;
    if (typeof ext.pid === 'number' && ext.pid > 0 && ext.pid !== this.pid() && this.deps.pidAlive(ext.pid)) {
      return ext;
    }
    return null;
  }

  private hostRecord(prev?: ExternalOrchestratorHost | null): ExternalOrchestratorHost {
    const client = this.deps.clientName();
    const at = this.now();
    return {
      label: outsideHostLabel(client).label,
      ...(client ? { client } : {}),
      sessionKey: this.sessionKey(),
      pid: this.pid(),
      claimedAt: prev?.claimedAt && prev.sessionKey === this.sessionKey() ? prev.claimedAt : at,
      lastSeenAt: at,
    };
  }

  /** Keep lastSeenAt / pid current while this chat calls tools. */
  touch(force = false): void {
    const id = this.boundId;
    if (!id) return;
    const ms = Date.now();
    if (!force && ms - this.lastTouch < TOUCH_EVERY_MS) return;
    this.lastTouch = ms;
    const t = this.deps.getThread(id);
    if (!t?.externalHost) return;
    try {
      this.deps.update(id, { externalHost: { ...t.externalHost, pid: this.pid(), lastSeenAt: this.now() } });
    } catch {
      /* archived under us */
    }
  }

  claim(args: { goal?: string; title?: string; id?: string; takeover?: boolean }):
    | { ok: true; thread: Thread; created: boolean }
    | { ok: false; text: string } {
    const want = args.id?.trim();
    const current = this.currentId();
    if (!want && current) {
      const t = this.deps.getThread(current)!;
      return { ok: true, thread: t, created: false };
    }
    if (want) {
      const t = this.deps.getThread(want);
      if (!t || t.status === 'archived') return { ok: false, text: `No live orchestrator ${want}.` };
      if (!t.externalHost) {
        return { ok: false, text: `${want} is a Sideboard-run orchestrator. Only one run from another app can be taken on here.` };
      }
      const holder = this.heldByAnotherChat(t);
      if (holder && !args.takeover) {
        return {
          ok: false,
          text: holder.sessionKey
            ? `Another ${holder.label} chat runs this orchestrator (last seen ${holder.lastSeenAt}); it comes back to that chat when it is resumed. A forked chat is a different chat. Take it over only if the person says so: call again with takeover: true.`
            : `Another ${holder.label} connection runs this orchestrator right now (last seen ${holder.lastSeenAt}). Take it over only if the person says so: call again with takeover: true.`,
        };
      }
      this.deps.update(t.id, { externalHost: this.hostRecord(t.externalHost) });
      this.boundId = t.id;
      this.autoTried = true;
      return { ok: true, thread: this.deps.getThread(t.id)!, created: false };
    }
    const goal = args.goal?.trim();
    if (!goal) return { ok: false, text: 'run_as_orchestrator needs a goal (or id to take one back).' };
    const { agent } = outsideHostLabel(this.deps.clientName());
    // Only Claude / Codex set the chat's agent (its icon); others keep the default orchestrator agent.
    const iconAgent = agent === 'claude' || agent === 'codex' ? agent : undefined;
    const created = this.deps.createChat({ title: args.title?.trim() || undefined, sourceRef: goal, ...(iconAgent ? { agent: iconAgent } : {}) });
    this.deps.update(created.id, { externalHost: this.hostRecord(null) });
    this.boundId = created.id;
    this.autoTried = true;
    return { ok: true, thread: this.deps.getThread(created.id)!, created: true };
  }

  /** Let go of the binding (after a hand-off or archive). */
  release(id: string): void {
    if (this.boundId === id) this.boundId = null;
  }

  /**
   * Held work for the orchestrator this chat runs: queued prompts (child
   * wakes, messages typed to it in Sideboard) and pending peer notes. Taken
   * once — the queue is cleared and the notes marked delivered.
   */
  async takeInbox(): Promise<string | null> {
    const id = this.currentId();
    if (!id) return null;
    this.touch();
    const { held, left } = await this.deps.withLock(id, async () => {
      const t = this.deps.getThread(id);
      if (!t?.externalHost || t.queue.length === 0) return { held: [] as string[], left: 0 };
      const items = t.queue.slice(0, HELD_ITEMS_PER_RESULT);
      const queue = t.queue.slice(items.length);
      const queueAttachments = (t.queueAttachments ?? []).slice(items.length);
      this.deps.update(id, { queue, queueAttachments, status: t.status === 'queued' ? 'idle' : t.status });
      return { held: items, left: queue.length };
    });
    const t = this.deps.getThread(id);
    const notes = t ? await takePeerNotesForTurn(t) : null;
    const name = t ? orchestratorDisplayName({ title: t.title }) : 'your orchestrator';
    const parts: string[] = [];
    if (held.length) {
      parts.push(
        `Held for ${name}, which you run (Sideboard does not run its turns): ${held.length} message${held.length === 1 ? '' : 's'} from its workspaces or from the person in Sideboard, oldest first.`,
        ...held.map((p, i) => `${i + 1}. ${clip(p, HELD_ITEM_MAX)}`),
        ...(left ? [`${left} more held; they come with your next Sideboard tool call.`] : []),
      );
    }
    if (notes) parts.push(notes);
    if (!this.sessionKey() && t) {
      parts.push(
        `Calls on this connection act as ${name} (${t.id}). This app does not say which chat is calling, so any chat sharing this connection acts as it too.`,
      );
    }
    return parts.length ? parts.join('\n') : null;
  }
}

/** Orchestrators run from another app, and whose workspaces would move. */
function directReports(threads: readonly Thread[], id: string): Thread[] {
  return threads.filter((t) => t.status !== 'archived' && t.parentThreadId === id);
}

export function registerOutsideOrchestratorTools(
  server: McpServer,
  outside: OutsideOrchestrator,
  deps: OutsideOrchestratorDeps,
): void {
  server.tool(
    'run_as_orchestrator',
    'Make this chat a Sideboard orchestrator — only when the person asks this chat to run a goal across several workspaces. For one task, use create_workspace without this. The org chart and fleet show it as run from this app; it owns the workspaces it creates (the normal workspace cap applies), send_to_chat warns when a chat belongs to another orchestrator, and note_orchestrator works. Sideboard never runs a turn for it: wakes from its workspaces and messages the person types to it in Sideboard wait, and come back attached to this chat’s next Sideboard tool result. While workspaces run, loop wait_for_turn on them. After this app restarts, a resumed Claude chat gets it back by itself; otherwise call again with id. hand_off_orchestrator gives its workspaces to a Sideboard orchestrator.',
    {
      goal: z.string().optional().describe('The goal this orchestrator owns, one or two sentences. Required unless id is passed.'),
      title: z.string().optional().describe('Short name (e.g. "Relay"). Shown as "<title> orchestrator".'),
      id: z.string().optional().describe('Take back an orchestrator this chat ran before (its id from the earlier result).'),
      takeover: z.boolean().optional().describe('Take it from another chat that still runs it. Only when the person says so.'),
    },
    async (args) => {
      const result = outside.claim(args);
      if (!result.ok) return { content: [{ type: 'text', text: result.text }], isError: true };
      const t = result.thread;
      const name = orchestratorDisplayName({ title: t.title });
      return mcpJson({
        ok: true,
        id: t.id,
        name,
        goal: t.sourceRef,
        created: result.created,
        runFrom: t.externalHost?.label,
        link: `sideboard://chat/${t.id}`,
        identity: outside.sessionKey()
          ? 'Tied to this chat: it comes back by itself when this chat is resumed. A forked chat does not get it.'
          : `This app does not say which chat is calling. After a restart, call run_as_orchestrator with id ${t.id}.`,
        next: 'create_workspace (omit parentChatId) for each part of the goal, send_to_chat the brief, then loop wait_for_turn.',
      });
    },
  );

  server.tool(
    'hand_off_orchestrator',
    'Hand an orchestrator that a chat in another app ran (list_org shows runFrom) to a Sideboard orchestrator, or let its workspaces go. to = a Sideboard orchestrator id moves its workspaces (and any sub-orchestrators) there and leaves that orchestrator a note with what was still waiting; omit to to leave them with no orchestrator (they stay on the Board and in list_org unowned). The outside orchestrator is archived. Only when the person asks — for example when the chat that ran it is gone.',
    {
      id: z.string().describe('The orchestrator run from another app (list_org).'),
      to: z.string().optional().describe('A Sideboard-run orchestrator id to take its workspaces. Omit to leave them unowned.'),
    },
    async ({ id, to }) => {
      const from = deps.getThread(id.trim());
      if (!from || from.status === 'archived' || !from.externalHost) {
        return { content: [{ type: 'text', text: `${id} is not a live orchestrator run from another app.` }], isError: true };
      }
      const toId = to?.trim();
      const target = toId ? deps.getThread(toId) : null;
      if (toId && (!target || target.status === 'archived' || !isOrchestratorThread(target) || target.externalHost || target.id === from.id)) {
        return { content: [{ type: 'text', text: `${toId} is not a live Sideboard-run orchestrator.` }], isError: true };
      }
      const moved = directReports(deps.getThreads(false), from.id);
      for (const child of moved) deps.update(child.id, { parentThreadId: target?.id ?? null });
      const held = await deps.withLock(from.id, async () => {
        const fresh = deps.getThread(from.id);
        const items = fresh ? [...fresh.queue] : [];
        deps.update(from.id, { queue: [], queueAttachments: [] });
        return items;
      });
      const fromName = orchestratorDisplayName({ title: from.title });
      let noted: string | null = null;
      if (target) {
        const lines = [
          `${fromName} (run from ${from.externalHost.label}) handed you ${moved.length} chat${moved.length === 1 ? '' : 's'}: ${moved.map((c) => `[${c.title}](sideboard://chat/${c.id})`).join(', ') || 'none'}. Its goal: ${clip(from.sourceRef, 200)}`,
          ...(held.length ? [`Still waiting for it: ${held.map((h) => clip(h, 240)).join(' | ')}`] : []),
        ];
        const res = await deps.note({ fromId: from.id, to: target.id, message: clip(lines.join('\n'), PEER_NOTE_MAX_CHARS) });
        noted = res.ok ? 'Left it a note (shown in its next turn; this did not start one).' : `Could not leave a note: ${res.error ?? 'unknown'}`;
      }
      await deps.archive(from.id);
      outside.release(from.id);
      const used = target ? orchChildWorkspaceCount(deps.getThreads(false), target.id) : 0;
      return mcpJson({
        ok: true,
        handedOff: moved.map((c) => ({ id: c.id, title: c.title })),
        to: target ? { id: target.id, name: orchestratorDisplayName({ title: target.title }) } : null,
        ...(noted ? { note: noted } : {}),
        ...(target && used > deps.cap() ? { overCap: `${orchestratorDisplayName({ title: target.title })} now owns ${used} workspaces, over the cap of ${deps.cap()}. It can finish them but cannot create more until some are archived.` } : {}),
        ...(!target ? { unowned: 'They stay on the Board and in list_org unowned.' } : {}),
        archived: from.id,
      });
    },
  );
}
