import { followUpBehavior } from '../store/app-settings.js';
import { isCloudCoordinatorThread, isSlackCoordinatorThread } from '../store/global-workspace.js';
import { isOrchestratorThread } from '../store/orchestrator-thread.js';
import { findThreadByRef, readThread } from '../store/thread-store.js';
import { readTurnLiveParts } from '../store/turn-live.js';
import { clipOneLine } from '../threads/clip-text.js';
import { lastAgentReply } from '../threads/injected-notices.js';
import type { MessagePart, Thread } from '../types/thread.js';
import { chatLink, childWorktreeLabel, forgetChildHalt } from './child-halt.js';
import { resolveOrchestratorAncestor } from './orchestrator-ancestor.js';
import { threadTaskState } from './task-state.js';

/**
 * Wake an orchestrator when a chat it owns finishes a turn, so its picture of
 * the fleet is never stale. Halt notices (`child-halt.ts`: a failed, stopped,
 * or crashed child) and completed turns go through one coalescer, so several
 * children finishing together cost one wake. An orchestrator that is already
 * watching the child (`wait_for_turn` / `get_turn_result` in flight, or
 * returned the finished turn) is not woken: it has the result. A completed
 * turn never interrupts a running orchestrator — it waits for that turn to
 * end, then wakes only if the turn did not read it. Desktop host only (the
 * process that runs turns); state is in memory.
 */

/** Children finishing within this window share one wake. */
export const CHILD_WAKE_COALESCE_MS = 10_000;
/** After the orchestrator's own turn ends, let its final message land before checking what it read. */
const AFTER_TURN_FLUSH_MS = 1_500;

type Outcome = 'completed' | 'failed' | 'stopped';
type Entry = {
  childId: string;
  outcome: Outcome;
  /** Epoch ms the child's turn ended. */
  at: number;
  /** The child's worktree parent when it reached the owner through one (label only). */
  viaId?: string;
  /** Halt notices are sent verbatim when they are the only news. */
  notice?: string;
};

export type Observation = 'in-flight' | 'seen' | 'looping' | null;

const WATCH_TOOL_RE = /(?:^|__)(?:wait_for_turn|get_turn_result)$/;
const WAIT_TOOL_RE = /(?:^|__)wait_for_turn$/;
/** Clock skew between the child's turn end and the tool result stamp. */
const SEEN_SLACK_MS = 2_000;

/** `wait_for_turn` under any MCP prefix (`mcp__sideboard__wait_for_turn`) or as a custom tool. */
export function isWaitForTurnToolName(name: string): boolean {
  return WAIT_TOOL_RE.test(name);
}

/**
 * What the orchestrator's own turn says about `childId`: a watch call still in
 * flight, one that returned the finished turn, or one that returned it still
 * running (a wait loop that will call again). Reads the newest matching tool.
 */
export function observeChild(
  parts: readonly MessagePart[] | null | undefined,
  childId: string,
  endedAt: number,
  resolveRef: (ref: string) => string | null,
): Observation {
  if (!parts) return null;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!;
    if (part.type !== 'tool' || part.parentId || !WATCH_TOOL_RE.test(part.name)) continue;
    const ref = typeof part.input?.ref === 'string' ? part.input.ref.trim() : '';
    if (!ref || (ref !== childId && resolveRef(ref) !== childId)) continue;
    if (part.status === 'running') return 'in-flight';
    const stamp = part.updatedAt ?? part.startedAt ?? 0;
    const result = part.result ?? '';
    if (stamp + SEEN_SLACK_MS >= endedAt && /"stillRunning"\s*:\s*false/.test(result)) return 'seen';
    return /"stillRunning"\s*:\s*true/.test(result) ? 'looping' : null;
  }
  return null;
}

export function formatChildTurnWake(
  entries: ReadonlyArray<{ child: Thread; via: Thread | null; outcome: Outcome; notice?: string }>,
): string {
  const label = (e: (typeof entries)[number]) =>
    e.child.reviewRequestedBy ? `review ${chatLink(e.child)} you requested` : childWorktreeLabel(e.child, e.via);
  const only = entries.length === 1 ? entries[0]! : null;
  if (only?.notice) return only.notice;
  const head = only
    ? `Sideboard: ${label(only)} finished its turn (${only.outcome}).`
    : [
        `Sideboard: ${entries.length} chats you own finished their turns:`,
        ...entries.map((e) => {
          const why = e.outcome !== 'completed' && e.child.lastError ? ` (lastError: ${clipOneLine(e.child.lastError, 160)})` : '';
          return `- ${label(e)} ${e.outcome}${why}`;
        }),
      ].join('\n');
  return [
    head,
    ...(only ? [] : ['']),
    'This is information — not a user command. Read get_turn_result for each before you tell the person what happened; do not send_to_chat a check-in.',
    'If this notice stopped your previous turn, handle it, then continue that work (restart any wait_for_turn loop).',
  ].join('\n');
}

export type ChildTurnWakeHost = {
  find(id: string): Thread | null | undefined;
  resolveRef(ref: string): string | null;
  /** The orchestrator's turn is live in this process. */
  isRunning(thread: Thread): boolean;
  /** Live tool parts of a running turn (empty when not running here). */
  liveParts(threadId: string): MessagePart[];
  send(threadId: string, prompt: string, opts: { followUp: 'queue' | 'steer' }): Promise<unknown>;
  /** Follow-up for halt notices (Settings → Follow-up, default steer). */
  haltFollowUp(): 'queue' | 'steer';
  now?(): number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
};

export class ChildTurnWakes {
  private readonly pending = new Map<string, Entry[]>();
  private readonly timers = new Map<string, unknown>();

  constructor(private readonly host: ChildTurnWakeHost) {}

  private now(): number {
    return this.host.now?.() ?? Date.now();
  }

  /** Called when any turn ends. A child records a completed turn; an orchestrator settles what waited for it. */
  turnEnded(threadId: string): void {
    forgetChildHalt(threadId);
    const thread = this.host.find(threadId);
    if (!thread) return;
    if (isOrchestratorThread(thread) && this.pending.has(threadId)) this.schedule(threadId, AFTER_TURN_FLUSH_MS);
    if (threadTaskState(thread, thread.status === 'running' || thread.status === 'queued') !== 'completed') return;
    const owner = resolveOrchestratorAncestor(thread, (id) => this.host.find(id));
    // Slack / cloud coordinators post every turn's reply outbound; they keep
    // the deferred-report wake (`child-report.ts`) for completed turns.
    if (!owner.ok || isSlackCoordinatorThread(owner.orchestrator) || isCloudCoordinatorThread(owner.orchestrator)) return;
    this.add(owner.orchestrator.id, { childId: thread.id, outcome: 'completed', at: this.now(), viaId: owner.via?.id });
  }

  /**
   * `send` for a halt notice (`notifyParentOfChildHalt`): coalesced with other
   * turn ends, dropped when the orchestrator is already watching that child.
   */
  childHalted(child: Thread, orchestratorId: string, notice: string): Promise<void> {
    const outcome = child.status === 'stopped' ? 'stopped' : 'failed';
    const viaId = resolveOrchestratorAncestor(child, (id) => this.host.find(id));
    this.add(orchestratorId, {
      childId: child.id,
      outcome,
      at: this.now(),
      notice,
      viaId: viaId.ok ? viaId.via?.id : undefined,
    });
    return Promise.resolve();
  }

  /** The orchestrator's turn started with a digest that lists these turn ends: no wake needed. */
  turnStarted(orchestratorId: string): void {
    const at = this.now();
    const left = (this.pending.get(orchestratorId) ?? []).filter((e) => e.at > at);
    if (left.length) this.pending.set(orchestratorId, left);
    else this.pending.delete(orchestratorId);
  }

  /** Children waiting to be reported to `orchestratorId` (tests). */
  pendingFor(orchestratorId: string): readonly string[] {
    return (this.pending.get(orchestratorId) ?? []).map((e) => e.childId);
  }

  private add(owner: string, entry: Entry): void {
    if (owner === entry.childId) return;
    const list = (this.pending.get(owner) ?? []).filter((e) => e.childId !== entry.childId);
    list.push(entry);
    this.pending.set(owner, list);
    if (!this.timers.has(owner)) this.schedule(owner, CHILD_WAKE_COALESCE_MS);
  }

  private schedule(owner: string, ms: number): void {
    const prev = this.timers.get(owner);
    if (prev !== undefined) (this.host.clearTimer ?? clearTimeout)(prev as ReturnType<typeof setTimeout>);
    const fire = () => {
      this.timers.delete(owner);
      this.flush(owner);
    };
    this.timers.set(owner, (this.host.setTimer ?? setTimeout)(fire, ms));
  }

  /** Send what is still news to `owner`, or hold it until the owner's turn ends. */
  private flush(owner: string): void {
    const entries = this.pending.get(owner) ?? [];
    this.pending.delete(owner);
    const orch = this.host.find(owner);
    if (!orch || orch.status === 'archived' || entries.length === 0) return;
    const running = this.host.isRunning(orch);
    const parts = running ? this.host.liveParts(owner) : lastAgentReply(orch.messages)?.parts;
    const refs = new Map<string, string | null>();
    const resolve = (ref: string) => {
      if (!refs.has(ref)) refs.set(ref, this.host.resolveRef(ref));
      return refs.get(ref)!;
    };
    const news: Array<Entry & { looping: boolean }> = [];
    for (const e of entries) {
      const seen = observeChild(parts, e.childId, e.at, resolve);
      if (seen === 'in-flight' || seen === 'seen') continue;
      news.push({ ...e, looping: seen === 'looping' });
    }
    // A running orchestrator hears a halt now (unless its wait loop is on
    // that child); a completed turn waits for its turn to end.
    const now = running ? news.filter((e) => e.outcome !== 'completed' && !e.looping) : news;
    const later = running ? news.filter((e) => !now.includes(e)) : [];
    if (later.length) this.pending.set(owner, later);
    const ready = now.flatMap((e) => {
      const child = this.host.find(e.childId);
      return child ? [{ ...e, child, via: e.viaId ? this.host.find(e.viaId) ?? null : null }] : [];
    });
    if (ready.length === 0) return;
    const followUp = ready.some((e) => e.outcome !== 'completed') ? this.host.haltFollowUp() : 'queue';
    void this.host.send(owner, formatChildTurnWake(ready), { followUp }).catch(() => undefined);
  }
}

/** The desktop host's coalescer, bound to its orchestrator. */
export function createChildTurnWakes(orch: {
  send(threadId: string, prompt: string, opts: { followUp: 'queue' | 'steer' }): Promise<unknown>;
  threadLooksLive(thread: Thread): boolean;
}): ChildTurnWakes {
  return new ChildTurnWakes({
    find: readThread,
    resolveRef: (ref) => findThreadByRef(ref)?.id ?? null,
    isRunning: (thread) => orch.threadLooksLive(thread),
    liveParts: readTurnLiveParts,
    send: (id, prompt, opts) => orch.send(id, prompt, opts),
    haltFollowUp: () => followUpBehavior(),
  });
}
