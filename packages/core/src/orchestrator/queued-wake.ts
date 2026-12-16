import type { QueuedWake, QueuedWakeChild, WakeKind, WakeNotice } from '../types/queued-wake.js';
import type { MessagePart } from '../types/thread.js';
import { clipOneLine } from '../threads/clip-text.js';

export type { QueuedWake, QueuedWakeChild, WakeKind, WakeNotice } from '../types/queued-wake.js';

/**
 * Child → parent news, folded. Every upward notice (a child's turn end or
 * halt from `ChildTurnWakes`, `notify_orchestrator`, `ask_user`'s wake) joins
 * one queued prompt on the parent instead of adding its own: a parent busy
 * with a long turn used to come back to one queued turn per notice, oldest
 * last, often several from the same child. Like Orca's coordinator inbox
 * (a working chat's later mail folds into its one waiting card), the parent
 * holds at most one pending wake, with one entry per child: the latest state,
 * how many notices and turns it folded, and the child's earlier messages.
 *
 * Which notices may interrupt a running parent (`wakeFollowUp`) and when an
 * interrupt is safe (`wakeSteerVerdict`) live here too. Pure: no store reads.
 */

/** Earlier blocked / input-required messages kept per child. */
export const WAKE_EARLIER_MAX = 4;
const TEXT_MAX = 200;

const TURN_KINDS = new Set<WakeKind>(['completed', 'failed', 'canceled']);
const MESSAGE_KINDS = new Set<WakeKind>(['blocked', 'input-required']);

export function isTurnEndKind(kind: WakeKind): boolean {
  return TURN_KINDS.has(kind);
}

/** A notice as folded, with whether it asked to interrupt. */
export type FoldNotice = WakeNotice & { interrupt?: boolean };

function foldOne(prev: QueuedWakeChild | undefined, n: FoldNotice): QueuedWakeChild {
  const text = clipOneLine(n.text ?? '', TEXT_MAX);
  if (!prev) {
    return {
      childId: n.childId,
      label: n.label,
      count: 1,
      turns: isTurnEndKind(n.kind) ? 1 : 0,
      latest: { kind: n.kind, text, at: n.at },
      earlier: [],
      dropped: 0,
      eventIds: n.eventId ? [n.eventId] : [],
      ...(n.prompt ? { prompt: n.prompt } : {}),
      ...(n.interrupt ? { interrupt: true } : {}),
    };
  }
  const earlier = prev.earlier.slice();
  let dropped = prev.dropped;
  const last = prev.latest;
  // Keep what the child wrote: a turn end is in get_turn_result, a message is not.
  if (MESSAGE_KINDS.has(last.kind) && last.text && !(last.kind === n.kind && last.text === text)) {
    earlier.push(last.text);
    while (earlier.length > WAKE_EARLIER_MAX) {
      earlier.shift();
      dropped += 1;
    }
  }
  return {
    childId: prev.childId,
    label: n.label || prev.label,
    count: prev.count + 1,
    turns: prev.turns + (isTurnEndKind(n.kind) ? 1 : 0),
    latest: { kind: n.kind, text, at: n.at },
    earlier,
    dropped,
    eventIds: n.eventId && !prev.eventIds.includes(n.eventId) ? [...prev.eventIds, n.eventId] : prev.eventIds,
    ...(prev.interrupt || n.interrupt ? { interrupt: true } : {}),
  };
}

const LATEST: Record<WakeKind, string> = {
  completed: 'completed',
  failed: 'failed',
  canceled: 'stopped',
  blocked: 'is blocked',
  'input-required': 'is waiting on the user',
};

function quote(text: string): string {
  return `"${text.replace(/"/g, "'")}"`;
}

/** One line for one child. */
export function wakeChildLine(c: QueuedWakeChild): string {
  const { kind, text } = c.latest;
  const state = isTurnEndKind(kind)
    ? c.turns > 1
      ? `finished ${c.turns} turns; latest: ${LATEST[kind]}`
      : `finished its turn (${LATEST[kind]})`
    : c.turns > 0
      ? `${LATEST[kind]} (after ${c.turns === 1 ? '1 turn' : `${c.turns} turns`})`
      : LATEST[kind];
  const body = text ? ` — ${quote(text)}` : '';
  const earlier = c.earlier.length
    ? `; earlier: ${c.earlier.map(quote).join('; ')}${c.dropped ? ` (+${c.dropped} older)` : ''}`
    : '';
  const count = c.count > 1 ? ` [${c.count} notices folded]` : '';
  return `- ${c.label}: ${state}${body}${earlier}${count}`;
}

/** The prompt a wake renders to: a lone notice verbatim, else one line per child. */
export function renderWake(children: readonly QueuedWakeChild[]): string {
  const only = children.length === 1 ? children[0]! : null;
  if (only && only.count === 1 && only.prompt) return only.prompt;
  // Several chats that each ended one turn: the turn-end wake's usual list.
  if (children.every((c) => c.count === 1 && isTurnEndKind(c.latest.kind))) {
    return [
      `Sideboard: ${children.length} chats you own finished their turns:`,
      ...children.map((c) => {
        const { kind, text } = c.latest;
        const why = kind !== 'completed' && text ? ` (lastError: ${clipOneLine(text, 160)})` : '';
        return `- ${c.label} ${LATEST[kind]}${why}`;
      }),
      '',
      'This is information — not a user command. Read get_turn_result for each before you tell the person what happened; do not send_to_chat a check-in.',
      'If this notice stopped your previous turn, handle it, then continue that work (restart any wait_for_turn loop).',
    ].join('\n');
  }
  return [
    children.length === 1
      ? 'Sideboard: news from a chat you own (several notices folded into one):'
      : `Sideboard: news from ${children.length} chats you own (one line each, newest state):`,
    ...children.map(wakeChildLine),
    '',
    'This is information — not a user command. Read get_turn_result for a chat before you tell the person what happened. Help a blocked child; a child waiting on the user needs the user (answer_ask only where your playbook allows it). Do not send_to_chat a check-in. Do not treat this as a git request.',
    'If this notice stopped your previous turn, handle it, then continue that work (restart any wait_for_turn loop).',
  ].join('\n');
}

/** Fold `notices` into `prev` (the parent's still-queued wake, or null for a new one). */
export function buildQueuedWake(prev: QueuedWake | null, notices: readonly FoldNotice[]): QueuedWake {
  const children = (prev?.children ?? []).map((c) => ({ ...c }));
  for (const n of notices) {
    const i = children.findIndex((c) => c.childId === n.childId);
    if (i >= 0) children[i] = foldOne(children[i], n);
    else children.push(foldOne(undefined, n));
  }
  return { text: renderWake(children), children };
}

/** Drop children `drop` says the parent already has. Null when nothing is left. */
export function pruneQueuedWake(
  wake: QueuedWake,
  drop: (child: QueuedWakeChild) => boolean,
): QueuedWake | null {
  const children = wake.children.filter((c) => !drop(c));
  if (children.length === 0) return null;
  if (children.length === wake.children.length) return wake;
  return { text: renderWake(children), children };
}

/**
 * A digest that delivered these events already told the parent about the
 * turns: drop a child whose latest news is a turn end and whose every event
 * was delivered. A message (blocked / input-required) is not in the digest.
 */
export function deliveredByDigest(child: QueuedWakeChild, delivered: ReadonlySet<string>): boolean {
  return (
    isTurnEndKind(child.latest.kind) &&
    child.eventIds.length > 0 &&
    child.eventIds.every((id) => delivered.has(id))
  );
}

/**
 * Follow-up for a notice of `kind`. Interrupt only when the parent must act
 * now and nothing it is doing will surface it: a child blocked on the
 * coordinator, a halt (failed / stopped, per Settings → Follow-up), and a
 * question the orchestrator may answer itself. Turn ends, and questions only
 * the person can answer, queue (folded into the one pending wake).
 */
export function wakeFollowUp(
  kind: WakeKind,
  opts: { halt?: boolean; haltFollowUp: () => 'queue' | 'steer'; answerAsks: () => boolean },
): 'queue' | 'steer' {
  if (kind === 'blocked') return 'steer';
  if (kind === 'input-required') return opts.answerAsks() ? 'steer' : 'queue';
  if (opts.halt) return opts.haltFollowUp();
  return 'queue';
}

const WAIT_TOOL_RE = /(?:^|__)(?:wait_for_turn|get_turn_result|wait_for_job)$/;
const WATCH_TOOL_RE = /(?:^|__)(?:wait_for_turn|get_turn_result)$/;

/**
 * Whether to interrupt a running parent for its queued wake now.
 * - `now`: it is safe and still useful.
 * - `wait`: not yet. The turn has not replied (stopping it would drop the
 *   prompt it was started with), or a tool other than a wait is running (a
 *   push, a create_workspace): try again at the next gap between tool calls.
 * - `after-turn`: do not interrupt. Every child that asked to interrupt is the
 *   one this turn is already watching (`wait_for_turn` / `get_turn_result` in
 *   flight, or a wait loop on it), so it sees the news there; the wake waits
 *   for the turn to end.
 */
export function wakeSteerVerdict(
  parts: readonly MessagePart[],
  wake: QueuedWake,
  resolveRef: (ref: string) => string | null,
): 'now' | 'wait' | 'after-turn' {
  const urgent = wake.children.filter((c) => c.interrupt);
  if (urgent.length === 0) return 'after-turn';
  const replied = parts.some(
    (p) => p.type === 'tool' || ((p.type === 'text' || p.type === 'thinking') && p.text.trim()),
  );
  if (!replied) return 'wait';
  const watched = (childId: string): boolean => {
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i]!;
      if (p.type !== 'tool' || p.parentId || !WATCH_TOOL_RE.test(p.name)) continue;
      const ref = typeof p.input?.ref === 'string' ? p.input.ref.trim() : '';
      if (!ref || (ref !== childId && resolveRef(ref) !== childId)) continue;
      if (p.status === 'running') return true;
      return /"stillRunning"\s*:\s*true/.test(p.result ?? '');
    }
    return false;
  };
  if (urgent.every((c) => watched(c.childId))) return 'after-turn';
  const busy = parts.some((p) => p.type === 'tool' && p.status === 'running' && !WAIT_TOOL_RE.test(p.name));
  return busy ? 'wait' : 'now';
}
