import { isCloudCoordinatorThread, isSlackCoordinatorThread } from '../store/global-workspace.js';
import { doneWhenNews, doneWhenNote } from '../review/completion-check-news.js';
import { recordTurnSyncEvent, type SyncTurnOutcome } from '../store/orchestrator-sync.js';
import { isOrchestratorThread } from '../store/orchestrator-thread.js';
import { findThreadByRef, readThread } from '../store/thread-store.js';
import { readTurnLiveParts } from '../store/turn-live.js';
import { clipOneLine } from '../threads/clip-text.js';
import { lastAgentReply } from '../threads/injected-notices.js';
import type { CompletionCheck } from '../types/completion-check.js';
import type { MessagePart, Thread } from '../types/thread.js';
import { chatLink, childWorktreeLabel, forgetChildHalt } from './child-halt.js';
import { reportTargetOf } from './report-target.js';
import { threadTaskState } from './task-state.js';
import { buildQueuedWake, type WakeNotice } from './queued-wake.js';

/**
 * Wake an orchestrator when a chat it hears about (`reportTargetOf`) settles a
 * turn, so its picture of the fleet is never stale. Every settled turn is
 * recorded for the "since your last turn" digest when it happens, from the
 * turn's real outcome (a stopped or archived turn is canceled, whatever the
 * chat's status says afterwards). Halt notices (`child-halt.ts`) and the other
 * turn ends go through one coalescer, so children settling together cost one
 * wake. An orchestrator that already read the finished turn (`wait_for_turn`
 * / `get_turn_result` returned it; for a canceled turn, its own stop or
 * archive of that chat) is not woken. A read still in flight has delivered
 * nothing, so that news is queued and the wait that takes it decides. No
 * notice interrupts a running orchestrator, whatever Settings → Follow-up
 * says: each is folded into the orchestrator's one queued wake
 * (`queued-wake.ts`, on disk with its queue). An orchestrator blocked in
 * `wait_for_turn` / `wait_for_job` gets the window skipped, and its wait takes
 * the wake as `events` (`wait-inbox.ts`); otherwise the wake runs after the
 * turn unless the turn read it first (checked when the wake starts). A
 * worker's completion-check verdict takes the same path (`doneWhenChecked`),
 * and its turn ends say when its PR does not meet its Done-when. Desktop
 * host only (the process that runs turns); only the coalescing window is in
 * memory.
 */

/** Children settling within this window share one wake. */
export const CHILD_WAKE_COALESCE_MS = 10_000;
/** After the orchestrator's own turn ends, let its final message land before checking what it read. */
const AFTER_TURN_FLUSH_MS = 1_500;

type Outcome = 'completed' | 'failed' | 'canceled';
type Entry = {
  childId: string;
  /** How the turn settled, or a completion-check verdict (`unmet` / `met`). */
  outcome: Outcome | 'unmet' | 'met';
  /** Epoch ms the child's turn settled. */
  at: number;
  /** The digest event this wake reports; set once the turn is recorded. */
  eventId?: string | null;
  /** The child's worktree parent when it reached the orchestrator through one (label only). */
  viaId?: string;
  /** Halt notices are sent verbatim when they are the only news. */
  notice?: string;
  /** One line for a folded wake: the turn's last reply line, or its error. */
  text?: string;
  /** A verdict's misses (`doneWhenNews`). */
  detail?: string;
};

const isVerdict = (outcome: Entry['outcome']): outcome is 'unmet' | 'met' => outcome === 'unmet' || outcome === 'met';

export type Observation = 'in-flight' | 'seen' | 'looping' | null;

const WATCH_TOOL_RE = /(?:^|__)(?:wait_for_turn|get_turn_result)$/;
const WAIT_TOOL_RE = /(?:^|__)wait_for_turn$/;
/** A wait that takes the parent's queued wake as `events` (`wait-inbox.ts`). */
const INBOX_WAIT_TOOL_RE = /(?:^|__)(?:wait_for_turn|wait_for_job)$/;
/** The orchestrator's own stop or archive of a chat: it knows that turn was canceled. */
const STOP_TOOL_RE = /(?:^|__)(?:stop_chat|archive_chat|archive_workspace|send_to_chat)$/;
/** Clock skew between the child's turn end and the tool result stamp. */
const SEEN_SLACK_MS = 2_000;

/** `wait_for_turn` under any MCP prefix (`mcp__sideboard__wait_for_turn`) or as a custom tool. */
export function isWaitForTurnToolName(name: string): boolean {
  return WAIT_TOOL_RE.test(name);
}

function toolRef(part: Extract<MessagePart, { type: 'tool' }>): string {
  return typeof part.input?.ref === 'string' ? part.input.ref.trim() : '';
}

/**
 * What the orchestrator's own turn says about `childId`: a watch call still in
 * flight, one that returned the finished turn, or one that returned it still
 * running (a wait loop that will call again). Reads the newest matching tool.
 * With `canceled`, the orchestrator's own stop or archive of that chat counts
 * as seen.
 */
export function observeChild(
  parts: readonly MessagePart[] | null | undefined,
  childId: string,
  endedAt: number,
  resolveRef: (ref: string) => string | null,
  opts: { canceled?: boolean } = {},
): Observation {
  if (!parts) return null;
  const isChild = (ref: string) => Boolean(ref) && (ref === childId || resolveRef(ref) === childId);
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!;
    if (part.type !== 'tool' || part.parentId) continue;
    if (opts.canceled && STOP_TOOL_RE.test(part.name) && isChild(toolRef(part))) {
      if (!/send_to_chat$/.test(part.name) || part.input?.force_stop === true) return 'seen';
    }
    if (!WATCH_TOOL_RE.test(part.name) || !isChild(toolRef(part))) continue;
    if (part.status === 'running') return 'in-flight';
    const stamp = part.updatedAt ?? part.startedAt ?? 0;
    const result = part.result ?? '';
    if (stamp + SEEN_SLACK_MS >= endedAt && /"stillRunning"\s*:\s*false/.test(result)) return 'seen';
    return /"stillRunning"\s*:\s*true/.test(result) ? 'looping' : null;
  }
  return null;
}

/**
 * The orchestrator's turn read `childId`'s state at or after `since`: a
 * finished `wait_for_turn` / `get_turn_result` on it. For news that is not a
 * turn end (a block, a question), that read showed it (`blockedReason`,
 * `taskState`). No slack: the child stamps its block before it notifies, so
 * an earlier read cannot have shown it.
 */
export function readChildSince(
  parts: readonly MessagePart[] | null | undefined,
  childId: string,
  since: number,
  resolveRef: (ref: string) => string | null,
): boolean {
  for (const part of parts ?? []) {
    if (part.type !== 'tool' || part.parentId || part.status !== 'done' || !WATCH_TOOL_RE.test(part.name)) continue;
    const ref = toolRef(part);
    if (!ref || (ref !== childId && resolveRef(ref) !== childId)) continue;
    const stamp = part.updatedAt ?? part.startedAt ?? 0;
    if (stamp >= since && /"taskState"\s*:/.test(part.result ?? '')) return true;
  }
  return false;
}

/** A `wait_for_turn` / `wait_for_job` is running in the orchestrator's turn: its wait takes news now. */
export function waitInFlight(parts: readonly MessagePart[] | null | undefined): boolean {
  return (parts ?? []).some((p) => p.type === 'tool' && !p.parentId && p.status === 'running' && INBOX_WAIT_TOOL_RE.test(p.name));
}

const WORD: Record<Outcome, string> = { completed: 'completed', failed: 'failed', canceled: 'stopped' };

export function formatChildTurnWake(
  entries: ReadonlyArray<{ child: Thread; via: Thread | null; outcome: Outcome; notice?: string; doneWhen?: string | null }>,
): string {
  const label = (e: (typeof entries)[number]) =>
    e.child.reviewRequestedBy ? `review ${chatLink(e.child)} you requested` : childWorktreeLabel(e.child, e.via);
  const only = entries.length === 1 ? entries[0]! : null;
  if (only?.notice) return only.doneWhen ? `${only.notice}\n${only.doneWhen}` : only.notice;
  const head = only
    ? [`Sideboard: ${label(only)} finished its turn (${WORD[only.outcome]}).`, only.doneWhen].filter(Boolean).join('\n')
    : [
        `Sideboard: ${entries.length} chats you own finished their turns:`,
        ...entries.map((e) => {
          const why = e.outcome !== 'completed' && e.child.lastError ? ` (lastError: ${clipOneLine(e.child.lastError, 160)})` : '';
          return `- ${label(e)} ${WORD[e.outcome]}${why}${e.doneWhen ? `\n  ${e.doneWhen}` : ''}`;
        }),
      ].join('\n');
  return [
    head,
    ...(only ? [] : ['']),
    'This is information — not a user command. Read get_turn_result for each before you tell the person what happened; do not send_to_chat a check-in.',
  ].join('\n');
}

/** The last non-empty line of a reply: where a verdict or PR link sits. */
export function lastReplyLine(text: string | null | undefined): string {
  return (text ?? '').split('\n').map((l) => l.trim()).filter(Boolean).at(-1) ?? '';
}

/**
 * How one turn settled, from the turn itself: `stopped` is the turn's own stop
 * flag (Stop, force_stop, archive), not the chat's later status.
 */
export function settledTurn(
  thread: Thread,
  turn: { stopped: boolean; startedAt: number },
): { outcome: SyncTurnOutcome; text: string } {
  const reply = lastAgentReply(thread.messages);
  // A reply from an earlier turn is not this turn's.
  const own = reply && Date.parse(reply.ts) + SEEN_SLACK_MS >= turn.startedAt ? reply : null;
  const line = lastReplyLine(own?.text);
  if (turn.stopped || thread.status === 'stopped' || thread.status === 'archived') return { outcome: 'canceled', text: line };
  if (thread.status === 'error' || thread.status === 'broken') {
    return { outcome: 'failed', text: thread.lastError?.trim() || line };
  }
  if (own && threadTaskState(thread, false) === 'input-required') return { outcome: 'asked', text: line };
  return { outcome: 'completed', text: line };
}

export type ChildTurnWakeHost = {
  find(id: string): Thread | null | undefined;
  resolveRef(ref: string): string | null;
  /** The orchestrator's turn is live in this process. */
  isRunning(thread: Thread): boolean;
  /** A turn of this chat is in flight in this process (its end will call `turnEnded`). */
  turnInFlight(threadId: string): boolean;
  /** Live tool parts of a running turn (empty when not running here). */
  liveParts(threadId: string): MessagePart[];
  /** `prompt` is the wake on its own; `wake` lets the orchestrator fold it into its queued wake. */
  send(threadId: string, prompt: string, opts: { followUp: 'queue'; wake?: WakeNotice[] }): Promise<unknown>;
  /** Record a settled turn for the digest; returns its event id. */
  recordTurn(input: { orchestratorId: string; chatId: string; outcome: SyncTurnOutcome; text: string }): string | null;
  now?(): number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
};

export class ChildTurnWakes {
  private readonly pending = new Map<string, Entry[]>();
  private readonly timers = new Map<string, unknown>();
  /** Halt notices raised while that chat's turn was still unwinding: its `turnEnded` records the event. */
  private readonly haltInTurn = new Map<string, Entry>();

  constructor(private readonly host: ChildTurnWakeHost) {}

  private now(): number {
    return this.host.now?.() ?? Date.now();
  }

  private find = (id: string) => this.host.find(id);

  /**
   * Called when any turn ends (`runTurn`'s finally). Records a reported chat's
   * outcome for the digest and queues its wake; an orchestrator settles what
   * waited for its turn to end.
   */
  turnEnded(threadId: string, turn: { stopped: boolean; startedAt: number }): void {
    forgetChildHalt(threadId);
    const halted = this.haltInTurn.get(threadId);
    this.haltInTurn.delete(threadId);
    const thread = this.host.find(threadId);
    if (!thread) return;
    if (isOrchestratorThread(thread) && this.pending.has(threadId)) this.schedule(threadId, AFTER_TURN_FLUSH_MS);
    const target = reportTargetOf(thread, this.find);
    if (!target) return;
    const settled = settledTurn(thread, turn);
    const eventId = this.host.recordTurn({ orchestratorId: target.orchestrator.id, chatId: thread.id, ...settled });
    // The halt notice already reports this turn.
    if (halted) return void (halted.eventId = eventId);
    // ask_user woke it already; queued work (a crash-continue, a follow-up) settles later.
    if (settled.outcome === 'asked' || thread.queue.length > 0) return;
    // Slack / cloud coordinators post every turn's reply outbound; a completed
    // turn keeps the deferred-report wake (`child-report.ts`) there.
    // An outbound coordinator blocked in a wait still gets it there, as an event.
    const outbound = isSlackCoordinatorThread(target.orchestrator) || isCloudCoordinatorThread(target.orchestrator);
    if (settled.outcome === 'completed' && outbound && !this.ownerWaiting(target.orchestrator.id)) return;
    this.add(target.orchestrator.id, {
      childId: thread.id,
      outcome: settled.outcome,
      at: this.now(),
      eventId,
      viaId: target.via?.id,
      text: settled.text,
    });
  }

  /**
   * `send` for a halt notice (`notifyParentOfChildHalt`): coalesced with other
   * turn ends, dropped when the orchestrator already read that child's finished turn.
   * `immediate` (a force-stop) folds it into the queued wake now instead of
   * after the window. It still never interrupts the orchestrator's turn.
   */
  childHalted(child: Thread, orchestratorId: string, notice: string, opts: { immediate?: boolean } = {}): Promise<void> {
    const outcome = child.status === 'stopped' ? 'canceled' : 'failed';
    const inFlight = this.host.turnInFlight(child.id);
    const entry: Entry = {
      childId: child.id,
      outcome,
      at: this.now(),
      notice,
      text: child.lastError?.trim() ?? '',
      viaId: reportTargetOf(child, this.find)?.via?.id,
      // A crash found by reconcile has no turn ending here: record it now.
      eventId: inFlight
        ? undefined
        : this.host.recordTurn({ orchestratorId, chatId: child.id, outcome, text: child.lastError?.trim() ?? '' }),
    };
    if (inFlight) this.haltInTurn.set(child.id, entry);
    this.add(orchestratorId, entry);
    if (opts.immediate) {
      const timer = this.timers.get(orchestratorId);
      if (timer !== undefined) (this.host.clearTimer ?? clearTimeout)(timer as ReturnType<typeof setTimeout>);
      this.timers.delete(orchestratorId);
      this.flush(orchestratorId);
    }
    return Promise.resolve();
  }

  /**
   * The orchestrator's turn started with a digest that delivered these
   * events: their wakes are no longer needed. Anything recorded after the
   * digest was built keeps its wake.
   */
  turnStarted(orchestratorId: string, delivered: ReadonlySet<string>): void {
    const left = (this.pending.get(orchestratorId) ?? []).filter((e) => !e.eventId || !delivered.has(e.eventId));
    if (left.length) this.pending.set(orchestratorId, left);
    else this.pending.delete(orchestratorId);
  }

  /** Children waiting to be reported to `orchestratorId` (tests). */
  pendingFor(orchestratorId: string): readonly string[] {
    return (this.pending.get(orchestratorId) ?? []).map((e) => e.childId);
  }

  /**
   * The completion check wrote a verdict on `workerId`: tell the chat it
   * reports to, once, whether or not that turn's own wake already fired. A
   * turn that starts or ends never sends this; only a new verdict does.
   */
  readonly doneWhenChecked = (workerId: string, check: CompletionCheck): void => {
    const worker = this.host.find(workerId);
    if (!worker || worker.status === 'archived') return;
    const target = reportTargetOf(worker, this.find);
    if (!target) return;
    const news = doneWhenNews(childWorktreeLabel(worker, target.via), check);
    if (!news) return;
    // An outbound coordinator posts every reply outbound: only the final miss wakes it unasked.
    const outbound = isSlackCoordinatorThread(target.orchestrator) || isCloudCoordinatorThread(target.orchestrator);
    if (outbound && check.status !== 'limit' && !this.ownerWaiting(target.orchestrator.id)) return;
    this.add(target.orchestrator.id, {
      childId: worker.id,
      outcome: news.kind,
      at: this.now(),
      notice: news.prompt,
      text: news.text,
      detail: news.detail,
      viaId: target.via?.id,
    });
  };

  private add(owner: string, entry: Entry): void {
    if (owner === entry.childId) return;
    // Every notice in the window stays: the wake folds them by event time and keeps each count and event id.
    const list = [...(this.pending.get(owner) ?? []), entry];
    this.pending.set(owner, list);
    // An owner blocked in a wait takes the news there now; otherwise children settling together share one wake.
    if (this.ownerWaiting(owner)) this.schedule(owner, 0);
    else if (!this.timers.has(owner)) this.schedule(owner, CHILD_WAKE_COALESCE_MS);
  }

  private ownerWaiting(owner: string): boolean {
    const orch = this.host.find(owner);
    return Boolean(orch && this.host.isRunning(orch) && waitInFlight(this.host.liveParts(owner)));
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

  /**
   * Fold what is still news into `owner`'s one queued wake. A running owner
   * is never interrupted: its wait takes the wake, or it runs after the turn.
   */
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
    const news = entries.flatMap((e) => {
      // A wait still in flight on that child has delivered nothing yet: queue it, and the wait that takes it decides (`wait-inbox.ts`).
      // Reading the worker's turn is not hearing its verdict.
      const seen = isVerdict(e.outcome) ? null : observeChild(parts, e.childId, e.at, resolve, { canceled: e.outcome === 'canceled' });
      if (seen === 'seen') return [];
      const child = this.host.find(e.childId);
      return child ? [{ ...e, child, via: e.viaId ? this.host.find(e.viaId) ?? null : null }] : [];
    });
    if (news.length === 0) return;
    const wake: WakeNotice[] = news.map((e) => {
      const { outcome } = e;
      // Read now, not when the turn ended: the check may have answered since.
      const doneWhen = isVerdict(outcome) ? null : doneWhenNote(e.child);
      const detail = isVerdict(outcome) ? e.detail : (doneWhen ?? undefined);
      return {
        childId: e.childId,
        label: e.child.reviewRequestedBy ? `review ${chatLink(e.child)} you requested` : childWorktreeLabel(e.child, e.via),
        kind: outcome,
        text: e.text ?? '',
        ...(detail ? { detail } : {}),
        prompt: isVerdict(outcome) ? e.notice! : formatChildTurnWake([{ ...e, outcome, doneWhen }]),
        eventId: e.eventId ?? null,
        at: new Date(e.at).toISOString(),
      };
    });
    void this.host.send(owner, buildQueuedWake(null, wake).text, { followUp: 'queue', wake }).catch(() => undefined);
  }
}

/** A turn result's `doneWhen`: only for a chat some orchestrator hears about. */
export function ownedDoneWhenNote(thread: Thread): string | null {
  return reportTargetOf(thread, readThread) ? doneWhenNote(thread) : null;
}

/** The desktop host's coalescer, bound to its orchestrator. */
export function createChildTurnWakes(
  orch: {
    send(threadId: string, prompt: string, opts: { followUp: 'queue'; wake?: WakeNotice[] }): Promise<unknown>;
    threadLooksLive(thread: Thread): boolean;
  },
  turnInFlight: (threadId: string) => boolean,
): ChildTurnWakes {
  return new ChildTurnWakes({
    find: readThread,
    resolveRef: (ref) => findThreadByRef(ref)?.id ?? null,
    isRunning: (thread) => orch.threadLooksLive(thread),
    turnInFlight,
    liveParts: readTurnLiveParts,
    send: (id, prompt, opts) => orch.send(id, prompt, opts),
    recordTurn: recordTurnSyncEvent,
  });
}
