/**
 * One responder action on its way: what is shown and hidden, the log written
 * before a request leaves, and what the vendor says of one sent before. Used by
 * the model's tools and the person's Approve and Undo (host-responder.ts).
 */
import { randomBytes } from 'node:crypto';
import { redactKeys, type Secret } from '../../store/command-keys.js';
import { SLOT, type ResponderHostAction } from '../automation/responder-config.js';
import { ACTION_MAX_BYTES, buildRequest, dig, sendRequest, type ResponderSend } from '../automation/responder-request.js';
import type { ResponderActionRecord } from '../automation/responder-types.js';
import { sameValue, type ResponderGuard } from '../automation/responder-values.js';
import { automationsListed } from '../automation/sandbox.js';
import { hostListsOf } from './host-options.js';
import type { HostState } from './host-admission.js';
import { stillHolds, type Holds } from './host-responder-check.js';
import { allResponderKeys, saveResponderEntry, type ResponderEntry, type ResponderKeys } from './host-responder-store.js';
import type { CloudHostStore } from './host-store.js';

/** The parts of a `CloudHost` this needs. */
export interface ResponderHost {
  readonly hostState: HostState;
  readonly store: CloudHostStore;
  readonly now: () => number;
  readonly opts: { lists?: readonly string[] };
}

export interface ResponderHooks {
  /** Tests stand in a vendor. Default: public addresses only, no redirect followed. */
  send?: ResponderSend;
  /**
   * A record was made or changed: where the host's push for it goes. An action
   * that can be undone without its answer is reported twice: as it leaves, and
   * with the outcome.
   */
  onRecord?: (record: ResponderActionRecord, automationId: string) => void;
  /** An earlier record changed because the vendor was asked about it. */
  onChange?: (record: ResponderActionRecord, automationId: string) => void;
}

export interface ResponderRun extends ResponderHooks {
  config: unknown;
  keys: ResponderKeys;
  /** What the run printed. Only a value in it, or in a lookup about such a value, is acted on. */
  output: string;
  automationId: string;
  /** Names the alert for the per-alert caps. Default: the output itself. */
  alert?: string;
  /** Other key values the host holds, e.g. the run's own. Never sent as a value, never shown. */
  otherSecrets?: readonly string[];
  /** Asked again after the vendor was, before anything is sent: false once the person has stopped it. */
  go?: () => boolean;
}

/** Refusals and asks kept per alert: planted text must not be able to fill the log or the phone. */
export const MAX_REFUSED_PER_ALERT = 20;
export const MAX_ASKING_PER_ALERT = 10;
export const DAY_MS = 24 * 3_600_000;
export const NOT_RUNNING = 'the responder is not running on this host';
export const UNKNOWN_OUTCOME = 'sent; the outcome is not known';
export const IN_FORCE = 'already in force, checked with the vendor just now, so nothing new was sent';
export const NOT_CHECKED = 'sent before, and whether it is still in force could not be checked, so it was not sent again. Approve to send it again';
/** Earlier sends of one value the vendor is asked about, newest first. */
export const CHECKS_MAX = 3;

/** Listed by the host, and serving: not held, locked, draining or stopped. */
export const responderOn = (host: ResponderHost): boolean => automationsListed(hostListsOf(host.opts)) && host.hostState === 'serving';

export const newRecordId = (): string => `ra${randomBytes(12).toString('hex')}`;
export const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** What must not be shown, or sent as a value. */
export interface Held {
  keyIds: string[];
  /** Responder and run keys, hidden even when cut short. */
  keys: Secret[];
  /** Long vault values, hidden whole. */
  vault: Secret[];
}

export function heldBy(host: ResponderHost, given: ResponderKeys, other: readonly string[]): Held {
  const all = [given, ...allResponderKeys(host.store)].flatMap((keys) => Object.entries(keys));
  return {
    keyIds: all.flatMap(([, k]) => (k.id ? [k.id] : [])),
    keys: [...all.map(([name, k]): Secret => [name, k.secret]), ...other.map((v): Secret => ['of this automation', v])],
    vault: host.store
      .vault()
      .items.filter((i) => (i.kind === 'env' || i.kind === 'cli' || i.kind === 'connector') && i.value.length >= 16)
      .map((i): Secret => [i.name, i.value]),
  };
}

/** Six and up, as `redactKeys` hides. */
export const guardOf = (held: Held): ResponderGuard => ({ keyIds: held.keyIds, secrets: [...held.keys, ...held.vault].map(([, v]) => v).filter((v) => v.length >= 6) });

/** The shortest piece of a key that is hidden on its own: a vendor may echo one cut short. */
export const PIECE = 12;

export function redact(text: string, held: Held): string {
  const whole = redactKeys(text, [...held.keys, ...held.vault]);
  const pieces = new Set<string>();
  for (const [, value] of held.keys) for (let i = 0; i + PIECE <= value.length; i++) pieces.add(value.slice(i, i + PIECE));
  let out = '';
  let hiddenTo = 0;
  for (let i = 0; i < whole.length; i++) {
    if (pieces.has(whole.slice(i, i + PIECE))) {
      if (i > hiddenTo || hiddenTo === 0) out += '[key]';
      hiddenTo = i + PIECE;
    }
    if (i >= hiddenTo) out += whole[i];
  }
  return out;
}

/** A value redaction would change is never sent: the record holds what was sent. */
export const holdsKey = (value: string, held: Held): boolean => guardOf(held).secrets.some((s) => s.includes(value) || value.includes(s)) || redact(value, held) !== value;

/** The response fields an undo names, or null when one is missing. */
export function undoFields(action: ResponderHostAction, response: unknown): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const [, name] of JSON.stringify(action.undo).matchAll(SLOT)) {
    if (!name!.startsWith('result.')) continue;
    const path = name!.slice('result.'.length).split('.');
    const found = dig(response, path.join('.'));
    if (found === undefined || found === null || typeof found === 'object') return null;
    let at = out;
    for (const key of path.slice(0, -1)) at = (at[key] ??= {}) as Record<string, unknown>;
    at[path.at(-1)!] = found;
  }
  return out;
}

/** Whether an undo could be built for this entry. A find looks its fields up at the time. */
export const undoable = (action: ResponderHostAction, result: Record<string, unknown> | null): boolean => !!action.undo && (!!action.undoFind || result !== null);

export interface Ctx {
  host: ResponderHost;
  hooks: ResponderHooks;
  keys: ResponderKeys;
  held: Held;
}

/** Keep the entry and tell whoever pushes. The answer is a copy: a caller cannot change the log. */
export function keep(ctx: Ctx, entry: ResponderEntry): ResponderActionRecord {
  saveResponderEntry(ctx.host.store, entry, ctx.host.now());
  const record = { ...entry.record };
  try {
    ctx.hooks.onRecord?.(record, entry.automationId);
  } catch {
    // A push that fails never undoes what happened.
  }
  return { ...record };
}

/** Records with a request under way: nothing else sends for one meanwhile. */
export const sending = new WeakMap<CloudHostStore, Set<string>>();

export function inFlight(store: CloudHostStore): Set<string> {
  let set = sending.get(store);
  if (!set) sending.set(store, (set = new Set()));
  return set;
}

/** Send an action. The log says so before the request leaves, so a crash cannot lose it. */
export async function perform(ctx: Ctx, entry: ResponderEntry): Promise<ResponderActionRecord> {
  const action = entry.action!;
  const fail = (detail: string): ResponderActionRecord => {
    entry.record = { ...entry.record, state: 'failed', detail, canUndo: false };
    return keep(ctx, entry);
  };
  let request: ReturnType<typeof buildRequest>;
  try {
    request = buildRequest(action.run, { value: entry.record.value, record: entry.record.id }, ctx.keys[action.keyName]?.secret ?? '');
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
  if (!responderOn(ctx.host)) return { ...entry.record, state: 'refused', detail: NOT_RUNNING };
  entry.sentAt = ctx.host.now();
  // An undo that needs only the value, or looks up the rest, does not wait for the answer.
  entry.result = undoFields(action, null);
  entry.record = { ...entry.record, state: 'failed', detail: UNKNOWN_OUTCOME, canUndo: undoable(action, entry.result) };
  entry.unsure = true;
  const busy = inFlight(ctx.host.store);
  busy.add(entry.record.id);
  let sent: Awaited<ReturnType<typeof sendRequest>>;
  try {
    // Either throws before anything is sent. If the host stops before the answer,
    // an undoable action has been reported by now.
    if (entry.record.canUndo) keep(ctx, entry);
    else saveResponderEntry(ctx.host.store, entry, ctx.host.now());
    sent = await sendRequest(request, ACTION_MAX_BYTES, ctx.hooks.send);
  } finally {
    busy.delete(entry.record.id);
  }
  if (sent.ok) {
    let response: unknown = null;
    try {
      response = JSON.parse(sent.text);
    } catch {
      // No fields to read.
    }
    delete entry.unsure;
    entry.result = action.undo ? undoFields(action, response) : null;
    entry.record = { ...entry.record, state: 'done', detail: null, canUndo: undoable(action, entry.result) };
  } else {
    // It may have acted: an undo that needs nothing from the answer stays open to the person.
    if (!sent.unknown) delete entry.unsure;
    entry.result = sent.unknown ? undoFields(action, null) : null;
    const why = redact(sent.why, ctx.held);
    entry.record = { ...entry.record, detail: sent.unknown ? `${why}; it may still have happened` : why, canUndo: sent.unknown && undoable(action, entry.result) };
  }
  try {
    return keep(ctx, entry);
  } catch {
    return { ...entry.record }; // locked or stopped meanwhile
  }
}

/** The vendor said it is in force: one that had no answer is done after all. */
export function found(ctx: Ctx, entry: ResponderEntry): void {
  if (!entry.unsure) return;
  delete entry.unsure;
  entry.record = { ...entry.record, state: 'done', detail: null, canUndo: undoable(entry.action!, entry.result) };
  changed(ctx, entry);
}

/** The vendor said it is not there. */
export function gone(ctx: Ctx, entry: ResponderEntry): void {
  const done = entry.record.state === 'done';
  delete entry.unsure;
  entry.record = {
    ...entry.record,
    state: done ? 'undone' : 'failed',
    detail: done ? 'no longer in force when checked: it was removed at the vendor' : 'checked with the vendor: it did not take effect',
    canUndo: false,
  };
  changed(ctx, entry);
}

/** Like `keep`, for a record from before this run: it is corrected where it is shown, not shown again. */
export function changed(ctx: Ctx, entry: ResponderEntry): void {
  saveResponderEntry(ctx.host.store, entry, ctx.host.now());
  try {
    ctx.hooks.onChange?.({ ...entry.record }, entry.automationId);
  } catch {
    // The log is what counts.
  }
}

/** Ask the vendor about each. Nothing is written until the answers are applied. */
export async function ask(ctx: Ctx, entries: ResponderEntry[], action: ResponderHostAction): Promise<Map<string, Holds>> {
  const answers = new Map<string, Holds>();
  for (const entry of entries.slice(-CHECKS_MAX)) {
    answers.set(entry.record.id, await stillHolds(entry, action, { key: ctx.keys[action.keyName]?.secret, send: ctx.hooks.send, now: ctx.host.now() }));
  }
  return answers;
}

/** The same value sent by the same request. Matched on the request, so editing an action's words or caps changes nothing. */
export const sameAsk = (entry: ResponderEntry, action: ResponderHostAction, value: string): boolean =>
  entry.record.action === action.name && sameValue(action.value, entry.record.value, value) && JSON.stringify(entry.action?.run) === JSON.stringify(action.run);
