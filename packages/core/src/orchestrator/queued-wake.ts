import { randomUUID } from 'node:crypto';
import type { QueuedWake, QueuedWakeChild, WakeItem, WakeKind, WakeNotice } from '../types/queued-wake.js';
import type { MessagePart } from '../types/thread.js';
import { clipOneLine } from '../threads/clip-text.js';

export type { QueuedWake, QueuedWakeChild, WakeItem, WakeKind, WakeNotice } from '../types/queued-wake.js';

/**
 * Child → parent news, folded. Every upward notice (a child's turn end or
 * halt from `ChildTurnWakes`, `notify_orchestrator`, `ask_user`'s wake) joins
 * one queued prompt on the parent instead of adding its own: a parent busy
 * with a long turn used to come back to one queued turn per notice, oldest
 * last, often several from the same child. Like Orca's coordinator inbox
 * (a working chat's later mail folds into its one waiting card), the parent
 * holds at most one pending wake, with one entry per child.
 *
 * An entry keeps each notice as an item, ordered by when the child's event
 * happened (not when the notice arrived), so the latest state is the newest
 * event, counts and digest event ids survive every fold, and pruning (a digest
 * that delivered an event, a question since answered) drops only that item.
 *
 * Which notices may interrupt a running parent (`wakeFollowUp`) and when an
 * interrupt is safe (`wakeSteerVerdict`) live here too. Pure: no store reads.
 */

/** Items kept per child; past it the oldest turn end goes first, then the oldest message. */
export const WAKE_ITEMS_MAX = 24;
/** Earlier messages shown per child line. */
export const WAKE_EARLIER_SHOWN = 4;
const TEXT_MAX = 200;

const TURN_KINDS = new Set<WakeKind>(['completed', 'failed', 'canceled']);

export function isTurnEndKind(kind: WakeKind): boolean {
  return TURN_KINDS.has(kind);
}

/**
 * The identity of the question a child is waiting on, from its ask block: the
 * question signature, or the block's stamp when it has none (an explicit
 * `notify_orchestrator` input-required). The digest and the wake use the same key.
 */
export function askWakeKey(
  chatId: string,
  block: { questionSignature?: string | null; at?: string | null } | null | undefined,
): string | null {
  const id = block?.questionSignature?.trim() || block?.at?.trim();
  return id ? `ask:${chatId}:${id}` : null;
}

/** A notice as folded, with whether it asked to interrupt. */
export type FoldNotice = WakeNotice & { interrupt?: boolean };

const ms = (at: string) => {
  const t = Date.parse(at);
  return Number.isFinite(t) ? t : 0;
};

function toItem(n: FoldNotice): WakeItem {
  return {
    kind: n.kind,
    text: clipOneLine(n.text ?? '', TEXT_MAX),
    at: n.at,
    ...(n.eventId ? { eventId: n.eventId } : {}),
    ...(n.askKey ? { askKey: n.askKey } : {}),
    ...(n.prompt ? { prompt: n.prompt } : {}),
    ...(n.interrupt ? { interrupt: true } : {}),
  };
}

function foldOne(prev: QueuedWakeChild | undefined, n: FoldNotice): QueuedWakeChild {
  const child: QueuedWakeChild = prev
    ? { ...prev, label: n.label || prev.label, items: prev.items.slice(), dropped: { ...prev.dropped } }
    : { childId: n.childId, label: n.label, notices: 0, items: [], dropped: { turns: 0, messages: 0 } };
  child.notices += 1;
  const item = toItem(n);
  // The same event or question again: keep one item, with the newest wording.
  const same = child.items.findIndex(
    (i) =>
      (item.eventId && i.eventId === item.eventId) ||
      (item.askKey && i.askKey === item.askKey) ||
      (!isTurnEndKind(item.kind) && i.kind === item.kind && i.text === item.text && !i.eventId && !i.askKey),
  );
  if (same >= 0) {
    const old = child.items[same]!;
    child.items[same] = { ...old, ...item, at: ms(item.at) >= ms(old.at) ? item.at : old.at, interrupt: old.interrupt || item.interrupt || undefined };
    if (!child.items[same]!.interrupt) delete child.items[same]!.interrupt;
  } else {
    child.items.push(item);
  }
  child.items.sort((a, b) => ms(a.at) - ms(b.at));
  while (child.items.length > WAKE_ITEMS_MAX) {
    const turn = child.items.findIndex((i) => isTurnEndKind(i.kind));
    const drop = turn >= 0 && turn < child.items.length - 1 ? turn : 0;
    const [gone] = child.items.splice(drop, 1);
    if (gone && isTurnEndKind(gone.kind)) child.dropped.turns += 1;
    else child.dropped.messages += 1;
  }
  return child;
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

export function wakeChildTurns(c: QueuedWakeChild): number {
  return c.items.filter((i) => isTurnEndKind(i.kind)).length + c.dropped.turns;
}

/** Whether any notice folded for this child asked to interrupt. */
export function wakeChildInterrupts(c: QueuedWakeChild): boolean {
  return c.items.some((i) => i.interrupt);
}

/** One line for one child: the newest event's state, the turn count, the child's earlier messages. */
export function wakeChildLine(c: QueuedWakeChild): string {
  const latest = c.items.at(-1);
  if (!latest) return `- ${c.label}: (no news)`;
  const turns = wakeChildTurns(c);
  const { kind, text } = latest;
  const state = isTurnEndKind(kind)
    ? turns > 1
      ? `finished ${turns} turns; latest: ${LATEST[kind]}`
      : `finished its turn (${LATEST[kind]})`
    : turns > 0
      ? `${LATEST[kind]} (after ${turns === 1 ? '1 turn' : `${turns} turns`})`
      : LATEST[kind];
  const body = text ? ` — ${quote(text)}` : '';
  const messages = c.items.slice(0, -1).filter((i) => !isTurnEndKind(i.kind) && i.text);
  const shown = messages.slice(-WAKE_EARLIER_SHOWN);
  const older = messages.length - shown.length + c.dropped.messages;
  const earlier = shown.length
    ? `; earlier: ${shown.map((i) => quote(i.text)).join('; ')}${older ? ` (+${older} older)` : ''}`
    : '';
  const count = c.notices > 1 ? ` [${c.notices} notices folded]` : '';
  return `- ${c.label}: ${state}${body}${earlier}${count}`;
}

/** The prompt a wake renders to: a lone notice verbatim, else one line per child. */
export function renderWake(children: readonly QueuedWakeChild[]): string {
  const only = children.length === 1 ? children[0]! : null;
  if (only && only.notices === 1 && only.items.length === 1 && only.items[0]!.prompt) return only.items[0]!.prompt;
  // Several chats that each ended one turn: the turn-end wake's usual list.
  if (children.every((c) => c.notices === 1 && c.items.length === 1 && isTurnEndKind(c.items[0]!.kind))) {
    return [
      `Sideboard: ${children.length} chats you own finished their turns:`,
      ...children.map((c) => {
        const { kind, text } = c.items[0]!;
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
  const children = (prev?.children ?? []).slice();
  for (const n of notices) {
    const i = children.findIndex((c) => c.childId === n.childId);
    if (i >= 0) children[i] = foldOne(children[i], n);
    else children.push(foldOne(undefined, n));
  }
  return { id: prev?.id ?? randomUUID(), text: renderWake(children), children };
}

/**
 * Drop the items `drop` says the parent already has; a child with none left
 * goes. Null when nothing is left; the same object when nothing changed.
 */
export function pruneQueuedWake(
  wake: QueuedWake,
  drop: (child: QueuedWakeChild, item: WakeItem) => boolean,
): QueuedWake | null {
  let changed = false;
  const children: QueuedWakeChild[] = [];
  for (const c of wake.children) {
    const items = c.items.filter((i) => !drop(c, i));
    if (items.length === c.items.length) {
      children.push(c);
      continue;
    }
    changed = true;
    if (items.length === 0) continue;
    const gone = c.items.length - items.length;
    children.push({ ...c, items, notices: Math.max(items.length, c.notices - gone) });
  }
  if (!changed) return wake;
  if (children.length === 0) return null;
  return { id: wake.id, text: renderWake(children), children };
}

/**
 * A digest delivered this item: a turn end whose event it carried, or a
 * question it listed as still waiting on the person. Everything else — a
 * blocked message, an event it did not carry — stays.
 */
export function deliveredByDigest(item: WakeItem, delivered: ReadonlySet<string>): boolean {
  return Boolean((item.eventId && delivered.has(item.eventId)) || (item.askKey && delivered.has(item.askKey)));
}

/**
 * Follow-up for a notice of `kind`. Interrupt only when the parent must act
 * now and nothing it is doing will surface it: a child blocked on the
 * coordinator, a halt (failed / stopped, per Settings → Follow-up), and a
 * question the orchestrator may answer itself (Settings allows it and no
 * question is marked forPerson). Turn ends, and questions only the person can
 * answer, queue (folded into the one pending wake).
 */
export function wakeFollowUp(
  kind: WakeKind,
  opts: { halt?: boolean; haltFollowUp: () => 'queue' | 'steer'; answerAsks: () => boolean; forPerson?: boolean },
): 'queue' | 'steer' {
  if (kind === 'blocked') return 'steer';
  if (kind === 'input-required') return !opts.forPerson && opts.answerAsks() ? 'steer' : 'queue';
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
  const urgent = wake.children.filter(wakeChildInterrupts);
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
