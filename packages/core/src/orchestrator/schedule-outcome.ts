/**
 * A prompt automation's run is recorded when its turn ends, not when its prompt
 * is queued: a turn that fails counts as a failure, and one the person's cloud
 * also runs (docs/system/cloud-automations-prompts.md) closes its claim then.
 *
 * The run row says it is still going (`running`), on disk. The turn's end
 * settles it; a sweep settles one whose end this process never saw (a restart,
 * a queued prompt the person removed).
 */
import { countedCloudRun } from './command-state.js';
import { PROMPT_RUN_LIMIT_MS } from '../cloud/automation/prompt-types.js';
import { cloudLink } from '../cloud/cloud-led.js';
import { editScheduleRow, listSchedules, recordScheduleRun, type ScheduledTask } from '../store/schedules.js';
import type { ScheduleRunOpen, ScheduleRunRecord } from '../store/schedule-types.js';
import { readThread } from '../store/thread-store.js';
import { isJobContinuePrompt } from '../mcp/wait-for-job.js';
import type { OrchestratorEvent, Thread } from '../types/thread.js';
import { isPidAlive } from './agent-pid.js';
import type { GateRun } from './schedule-gate.js';

export const RUN_STOPPED_ERROR = 'Stopped before it finished.';
export const RUN_INTERRUPTED_ERROR = 'Sideboard quit or stalled before this run finished.';
export const RUN_NEVER_RAN_ERROR = 'Its prompt was removed before it ran.';
export const RUN_CHAT_GONE_ERROR = 'Its chat was deleted before the run finished.';
export const RUN_FAILED_ERROR = 'The agent’s turn failed.';
export const RUN_ARCHIVED_UNSEEN_ERROR = 'Its chat was archived, and how its turn ended was not seen.';

const ERROR_MAX = 500;
/** `stop()`'s note when a new message interrupts the turn: the chat carries on. */
const STEERED = 'Stopped to send the next prompt';
/** A follow-on is queued by the turn that just ended, a few microtasks after it says it has. */
const AFTER_TURN_MS = 250;
export const RUN_SWEEP_MS = 60_000;

export type RunVerdict =
  /** Not over: ask again. */
  | 'open'
  /** Nothing shows its prompt was ever run. */
  | 'never'
  /** A session limit: it carries on later, in this chat or a new one. */
  | { carriesOnIn: string }
  | { error: string | null };

const isContinuation = (prompt: string) =>
  prompt.startsWith('The previous agent process ended before it finished.') || isJobContinuePrompt(prompt);

/** How many times `sent` is in `text`: two firings can be joined into one prompt. */
const copies = (text: string, sent: string) => text.split(sent).length - 1;

/** A chat whose turn runs on this Mac: not one the cloud runs, nor an outside agent's inbox. */
export const hasTurnHere = (chat: Thread): boolean => !cloudLink(chat.id) && !chat.externalHost;

/**
 * A send joins a prompt onto one the agent has not answered, and that message
 * keeps its earlier time. `before` and `after` are the chat around the send:
 * the time of the message that took `sent`, if one did.
 */
export function joinedMessageTime(before: Thread, after: Thread, sent: string): string | undefined {
  const took = [...after.messages].reverse().find((m) => m.role === 'user' && m.origin !== 'continue');
  if (!took) return undefined;
  const had = before.messages.find((m) => m.role === 'user' && m.ts === took.ts)?.text ?? '';
  return copies(took.text, sent) > copies(had, sent) ? took.ts : undefined;
}

function failureText(chat: Thread): string {
  const said = [...chat.messages].reverse().find((m) => m.role === 'agent')?.text?.trim();
  return (chat.lastError?.trim() || said || RUN_FAILED_ERROR).slice(0, ERROR_MAX);
}

/**
 * How the run started at `at` stands. `ended` is the chat as its turn left it;
 * `now` is the chat once anything that turn queued is there.
 */
export function judgeScheduleRun(input: {
  at: string;
  running: ScheduleRunOpen;
  ended: Thread | null;
  now: Thread | null;
  createdAt: (chatId: string) => string | null;
  /** `ended` was read as its turn finished, before a finished one-off is archived. */
  atTurnEnd?: boolean;
  /** Open runs of this chat fired later with the same prompt: that many queued copies are theirs. */
  later?: number;
}): RunVerdict {
  const { at, running, ended, now, createdAt, atTurnEnd, later = 0 } = input;
  if (!ended || !now) return { error: RUN_CHAT_GONE_ERROR };
  const sibling = now.quotaContinuationIds?.find((id) => (createdAt(id) ?? '') >= at);
  if (sibling) return { carriesOnIn: sibling };
  // An archived chat is never resumed, and keeps the time it was waiting for.
  if (now.quotaResumeAt) return now.status === 'archived' ? { error: RUN_STOPPED_ERROR } : { carriesOnIn: now.id };
  const halted = now.status === 'stopped' && now.lastError !== STEERED;
  if (!halted && now.queue[0] && isContinuation(now.queue[0])) return 'open';
  const from = running.since ?? running.from ?? at;
  // Still queued, now or as that turn ended: it did not run in that turn. A Stop on an earlier turn
  // only parks it; a message that joins it and interrupts queues both. An archived chat runs nothing.
  const waits = (chat: Thread) => chat.queue.reduce((n, q) => n + copies(q, running.sent), 0) > later;
  if (!running.since && (waits(ended) || waits(now))) {
    return now.status === 'archived' ? { error: RUN_STOPPED_ERROR } : 'open';
  }
  const ran = ended.messages.some(
    (m) => m.role === 'user' && m.ts >= from && (running.since !== undefined || m.text.includes(running.sent)),
  );
  if (ended.status === 'running' || ended.status === 'queued') return 'open';
  if (!ran) return 'never';
  // The turn archived its own chat, which ends the turn: that is its work done, not a Stop.
  if (running.selfArchived && (ended.status === 'archived' || ended.status === 'stopped')) return { error: null };
  // Archiving stops the turn. One archived for finishing was not yet, when its turn ended, and is
  // settled before it is archived: found archived later, nothing says how its turn ended.
  if (ended.status === 'archived') return { error: atTurnEnd ? RUN_STOPPED_ERROR : RUN_ARCHIVED_UNSEEN_ERROR };
  if (ended.status === 'stopped') {
    if (ended.stop?.kind === 'crash') return { error: RUN_INTERRUPTED_ERROR };
    return { error: ended.lastError === STEERED ? null : RUN_STOPPED_ERROR };
  }
  return { error: ended.status === 'error' ? failureText(ended) : null };
}

/** The claim of each open run started in this app run. A restart loses them: the gate's ledger reports those. */
const claims = new Map<string, GateRun>();
/** Runs a sweep found no turn for. A second sweep says the same before it is recorded. */
const unrun = new Set<string>();
let sweepTimer: ReturnType<typeof setTimeout> | null = null;
const afterTurn = new Set<ReturnType<typeof setTimeout>>();
const watched = new WeakSet<object>();

const keyOf = (id: string, at: string) => `${id}|${at}`;

type OpenRun = { task: ScheduledTask; run: ScheduleRunRecord & { running: ScheduleRunOpen } };

function openRuns(): OpenRun[] {
  return listSchedules().flatMap((task) =>
    task.runs.flatMap((run) => (run.running ? [{ task, run: { ...run, running: run.running } }] : [])),
  );
}

/** A claim whose run is gone (the automation was deleted) did not count. */
function dropOrphans(open: OpenRun[]): void {
  const live = new Set(open.map((o) => keyOf(o.task.id, o.run.at)));
  for (const [key, claim] of claims) {
    if (live.has(key)) continue;
    claims.delete(key);
    claim.done(false);
  }
}

/** The run is over: written, then its claim closed. */
function settle(open: OpenRun, error: string | null): void {
  const { task, run } = open;
  editScheduleRow(task.id, (prev) => {
    const runs = prev.runs.map((r): ScheduleRunRecord => {
      if (r.at !== run.at || !r.running) return r;
      return { at: r.at, threadId: r.threadId, promptSent: true, ...(error ? { error } : {}) };
    });
    return { ...prev, runs, lastError: runs[0]?.at === run.at ? error : prev.lastError };
  });
  const key = keyOf(task.id, run.at);
  // Before the claim closes, so the cloud hears of the state this run left.
  if (error === null) countedCloudRun(task.id);
  claims.get(key)?.done(error === null);
  claims.delete(key);
  unrun.delete(key);
}

/** From now any turn of `chatId` is this run's. */
function carryOn(open: OpenRun, chatId: string): void {
  // A new chat has its prompt already, so everything in it is the run's.
  const made = chatId === open.run.threadId ? null : readThread(chatId)?.createdAt;
  const since = made ?? new Date().toISOString();
  editScheduleRow(open.task.id, (prev) => ({
    ...prev,
    lastThreadId: prev.runs[0]?.at === open.run.at ? chatId : prev.lastThreadId,
    runs: prev.runs.map((r) =>
      r.at === open.run.at && r.running ? { ...r, threadId: chatId, running: { ...r.running, since } } : r,
    ),
  }));
}

/** `turnEnd` when a turn of `ended` just finished: one that was not this run's says nothing. */
function check(open: OpenRun, ended: Thread | null, turnEnd: boolean): void {
  const id = open.run.threadId;
  const now = id ? readThread(id) : null;
  const { sent, edited } = open.run.running;
  // Runs sharing a prompt the person rewrote were joined into it: one queued copy is all of theirs.
  const later = edited
    ? 0
    : openRuns().filter((o) => o.run.threadId === id && o.run.running.sent === sent && o.run.at > open.run.at).length;
  const verdict = judgeScheduleRun({
    later,
    at: open.run.at,
    running: open.run.running,
    ended,
    now,
    createdAt: (chatId) => readThread(chatId)?.createdAt ?? null,
    atTurnEnd: turnEnd,
  });
  const key = keyOf(open.task.id, open.run.at);
  if (verdict === 'open') return void unrun.delete(key);
  if (verdict === 'never') {
    if (turnEnd) return;
    if (!unrun.has(key)) return void unrun.add(key);
    return settle(open, RUN_NEVER_RAN_ERROR);
  }
  if ('carriesOnIn' in verdict) {
    // Waiting out a limit in the same chat is noted once.
    if (verdict.carriesOnIn === id && open.run.running.since) return;
    return carryOn(open, verdict.carriesOnIn);
  }
  settle(open, verdict.error);
}

function checkOne(open: OpenRun, ended: Thread | null, turnEnd: boolean): void {
  try {
    check(open, ended, turnEnd);
  } catch (err) {
    console.error('automation run result:', err);
  }
}

/**
 * The person is rewriting queue item `index` of `chat`. A run waiting in that
 * item waits for the new words, and is judged by the turn that runs them.
 */
export function followQueuedEdit(chat: Thread, index: number, text: string): void {
  const old = chat.queue[index] ?? '';
  const waiting = openRuns()
    .filter((o) => o.run.threadId === chat.id && !o.run.running.since && !text.includes(o.run.running.sent))
    .sort((a, b) => a.run.at.localeCompare(b.run.at));
  for (const sent of new Set(waiting.map((o) => o.run.running.sent))) {
    const here = copies(old, sent);
    if (!here) continue;
    const runs = waiting.filter((o) => o.run.running.sent === sent);
    // Copies queue oldest run first, and the last runs fired are the ones still waiting.
    const total = chat.queue.reduce((n, q) => n + copies(q, sent), 0);
    const first = chat.queue.slice(0, index).reduce((n, q) => n + copies(q, sent), 0) - Math.max(0, total - runs.length);
    const mine = runs[0]!.run.running.edited ? runs : runs.slice(-total).slice(Math.max(0, first), Math.max(0, first + here));
    for (const { task, run } of mine) {
      editScheduleRow(task.id, (prev) => ({
        ...prev,
        runs: prev.runs.map((r) =>
          r.at === run.at && r.running ? { ...r, running: { ...r.running, sent: text, edited: true } } : r,
        ),
      }));
    }
  }
}

/** A finished one-off is about to be archived: settle its run while its chat still says how it ended. */
export function settleScheduleRunsBeforeArchive(chatId: string): void {
  const chat = readThread(chatId);
  for (const open of openRuns()) {
    if (open.run.threadId === chatId) checkOne(open, chat, true);
  }
}

/** A turn of this chat just ended. */
export function noteScheduleTurnEnd(chatId: string): void {
  const mine = openRuns().filter((o) => o.run.threadId === chatId);
  if (!mine.length) return;
  // As the turn left it, before a finished one-off chat is archived.
  const read = readThread(chatId);
  const ended = read ? { ...read, messages: [...read.messages] } : null;
  const timer = setTimeout(() => {
    afterTurn.delete(timer);
    const fresh = openRuns();
    for (const { task, run } of mine) {
      const open = fresh.find((o) => o.task.id === task.id && o.run.at === run.at);
      if (open) checkOne(open, ended, true);
    }
    dropOrphans(openRuns());
  }, AFTER_TURN_MS);
  // Not unref'd: a CLI that ran the turn itself stays long enough to record it.
  afterTurn.add(timer);
}

/** Hear every turn's end. Safe to call any number of times. */
export function watchScheduleTurns(orch: { on: (listener: (event: OrchestratorEvent) => void) => () => void }): void {
  if (watched.has(orch)) return;
  watched.add(orch);
  orch.on((event) => {
    if (event.type !== 'turn_finished') return;
    try {
      noteScheduleTurnEnd(event.threadId);
    } catch (err) {
      console.error('automation run result:', err);
    }
  });
}

/**
 * Settle what no turn end will. Another process's run is left to it while it
 * lives, up to a run's limit: past that its id may be some other process's.
 */
export function sweepScheduleRuns(): void {
  const open = openRuns();
  dropOrphans(open);
  for (const item of open) {
    const { pid } = item.run.running;
    const recent = Date.now() - Date.parse(item.run.at) < PROMPT_RUN_LIMIT_MS;
    if (pid !== process.pid && recent && isPidAlive(pid)) continue;
    checkOne(item, item.run.threadId ? readThread(item.run.threadId) : null, false);
  }
}

/** While a run is open: hear turns end (`listen`), and sweep. The desktop host only calls this. */
export function armScheduleRunSweep(listen: () => Promise<void> = async () => {}): void {
  if (sweepTimer || openRuns().length === 0) return;
  void listen().catch((err: unknown) => console.error('automation run result:', err));
  sweepTimer = setTimeout(() => {
    sweepTimer = null;
    try {
      sweepScheduleRuns();
      armScheduleRunSweep(listen);
    } catch (err) {
      console.error('automation run result:', err);
    }
  }, RUN_SWEEP_MS);
  sweepTimer.unref?.();
}

/** The prompt is in `chatId`; the run is recorded when its turn ends, and `claim` closed then. */
export function recordOpenScheduleRun(
  scheduleId: string,
  input: { chatId: string; sent: string; firedAt: Date; claim: GateRun | null; from?: string },
): ScheduledTask {
  const task = recordScheduleRun(scheduleId, {
    lastThreadId: input.chatId,
    lastError: null,
    firedAt: input.firedAt,
    running: { pid: process.pid, sent: input.sent.trim(), ...(input.from ? { from: input.from } : {}) },
  });
  if (input.claim) claims.set(keyOf(scheduleId, input.firedAt.toISOString()), input.claim);
  return task;
}

/** On quit and between tests: timers only. Open runs stay on disk for the next launch. */
export function clearScheduleRunWatch(): void {
  if (sweepTimer) clearTimeout(sweepTimer);
  sweepTimer = null;
  for (const timer of afterTurn) clearTimeout(timer);
  afterTurn.clear();
  claims.clear();
  unrun.clear();
}
