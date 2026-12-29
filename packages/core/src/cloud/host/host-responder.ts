/**
 * The responder's hands on the cloud host
 * (docs/system/cloud-automations-actions.md): the two things a model may ask
 * for (`lookup`, `act`), and the two only the person may (`approve`, `undo`).
 *
 * The model names a tool, a value and a reason. Everything else is fixed by
 * the person, and every check that fails means no request.
 */
import { createHash, randomBytes } from 'node:crypto';
import { redactKeys, type Secret } from '../../store/command-keys.js';
import { parseResponderConfig, SLOT, type ResponderHostAction, type ResponderHostConfig } from '../automation/responder-config.js';
import { ACTION_MAX_BYTES, buildRequest, dig, fillText, LOOKUP_MAX_BYTES, sendRequest, type ResponderSend, type Slots } from '../automation/responder-request.js';
import type { ResponderActionRecord, ResponderTools, ResponderValueType } from '../automation/responder-types.js';
import { appearsIn, protectedReason, sameValue, valueTypeReason, type ResponderGuard } from '../automation/responder-values.js';
import { automationsListed } from '../automation/sandbox.js';
import { hostListsOf } from './host-options.js';
import type { HostState } from './host-admission.js';
import {
  allResponderKeys,
  responderConfig,
  responderEntries,
  responderKeys,
  responderOffs,
  saveResponderConfig,
  saveResponderEntry,
  takeResponderLookup,
  TURNED_OFF,
  type ResponderEntry,
  type ResponderKeys,
} from './host-responder-store.js';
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
}

/** Refusals and asks kept per alert: planted text must not be able to fill the log or the phone. */
const MAX_REFUSED_PER_ALERT = 20;
const MAX_ASKING_PER_ALERT = 10;
const DAY_MS = 24 * 3_600_000;
const NOT_RUNNING = 'the responder is not running on this host';
const UNKNOWN_OUTCOME = 'sent; the outcome is not known';

/** Listed by the host, and serving: not held, locked, draining or stopped. */
export const responderOn = (host: ResponderHost): boolean => automationsListed(hostListsOf(host.opts)) && host.hostState === 'serving';

const newRecordId = (): string => `ra${randomBytes(12).toString('hex')}`;
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/** What must not be shown, or sent as a value. */
interface Held {
  keyIds: string[];
  /** Responder and run keys, hidden even when cut short. */
  keys: Secret[];
  /** Long vault values, hidden whole. */
  vault: Secret[];
}

function heldBy(host: ResponderHost, given: ResponderKeys, other: readonly string[]): Held {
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
const guardOf = (held: Held): ResponderGuard => ({ keyIds: held.keyIds, secrets: [...held.keys, ...held.vault].map(([, v]) => v).filter((v) => v.length >= 6) });

/** The shortest piece of a key that is hidden on its own: a vendor may echo one cut short. */
const PIECE = 12;

function redact(text: string, held: Held): string {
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
const holdsKey = (value: string, held: Held): boolean => guardOf(held).secrets.some((s) => s.includes(value) || value.includes(s)) || redact(value, held) !== value;

/** The response fields an undo names, or null when one is missing. */
function undoFields(action: ResponderHostAction, response: unknown): Record<string, unknown> | null {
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
const undoable = (action: ResponderHostAction, result: Record<string, unknown> | null): boolean => !!action.undo && (!!action.undoFind || result !== null);

interface Ctx {
  host: ResponderHost;
  hooks: ResponderHooks;
  keys: ResponderKeys;
  held: Held;
}

/** Keep the entry and tell whoever pushes. The answer is a copy: a caller cannot change the log. */
function keep(ctx: Ctx, entry: ResponderEntry): ResponderActionRecord {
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
const sending = new WeakMap<CloudHostStore, Set<string>>();

function inFlight(store: CloudHostStore): Set<string> {
  let set = sending.get(store);
  if (!set) sending.set(store, (set = new Set()));
  return set;
}

/** Send an action. The log says so before the request leaves, so a crash cannot lose it. */
async function perform(ctx: Ctx, entry: ResponderEntry): Promise<ResponderActionRecord> {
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
    entry.result = action.undo ? undoFields(action, response) : null;
    entry.record = { ...entry.record, state: 'done', detail: null, canUndo: undoable(action, entry.result) };
  } else {
    // It may have acted: an undo that needs nothing from the answer stays open to the person.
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

export interface Responder {
  /** All the model call is given. */
  tools: ResponderTools;
  /** The actions of this run, as they stand. */
  records(): ResponderActionRecord[];
}

/**
 * The tools for one alert, or null when the host does not run the responder.
 * Throws `ResponderConfigError` on a config that does not pass its checks.
 */
export function createResponder(host: ResponderHost, run: ResponderRun): Responder | null {
  if (!responderOn(host)) return null;
  const config: ResponderHostConfig = parseResponderConfig(structuredClone(run.config));
  const { automationId, output } = run;
  saveResponderConfig(host.store, automationId, config);
  const offs = responderOffs(host.store, automationId);
  const turnedOff = (): boolean => responderOffs(host.store, automationId) !== offs;
  const keys = structuredClone(run.keys);
  const holding = () => heldBy(host, keys, run.otherSecrets ?? []);
  const ctx: Ctx = { host, hooks: run, keys, held: holding() };
  /** Read afresh at each ask: a vendor id added while this run goes is not acted on either. */
  const nowHeld = (): Held => (ctx.held = holding());
  const alert = run.alert ?? createHash('sha256').update(output).digest('hex').slice(0, 32);
  /** Answers of lookups made about a value that was in the output. */
  const answers: string[] = [];
  const made = new Map<string, Promise<ResponderActionRecord>>();
  const mine: string[] = [];

  const inEvidence = (type: ResponderValueType, value: string) => appearsIn(output, type, value) || answers.some((a) => appearsIn(a, type, value));

  async function lookup(name: string, value: string): Promise<{ ok: boolean; text: string }> {
    const no = (text: string) => ({ ok: false, text });
    if (!responderOn(host)) return no(NOT_RUNNING);
    if (turnedOff()) return no(`refused: ${TURNED_OFF}`);
    const found = config.lookups.find((l) => l.name === name);
    if (!found) return no('there is no lookup of that name');
    const current = responderConfig(host.store, automationId)?.lookups.find((l) => l.name === name);
    if (JSON.stringify(current) !== JSON.stringify(found)) return no('refused: the lookup changed since this run started');
    const type = typeof value === 'string' ? valueTypeReason(found.value, value) : 'not a value';
    if (type) return no(`refused: ${type}`);
    if (!inEvidence(found.value, value)) return no('refused: that value is not in the output or in a lookup about it');
    const held = nowHeld();
    if (holdsKey(value, held)) return no('refused: it is part of a key this host holds');
    if (!takeResponderLookup(host.store, [automationId, alert, found.name], found.maxPerAlert, host.now())) {
      return no('refused: that lookup has reached its limit for this alert');
    }
    let request: ReturnType<typeof buildRequest>;
    try {
      request = buildRequest(found.run, { value, record: '' }, ctx.keys[found.keyName]?.secret ?? '');
    } catch (err) {
      return no(redact(err instanceof Error ? err.message : String(err), held));
    }
    const sent = await sendRequest(request, LOOKUP_MAX_BYTES, run.send);
    // Held, locked or turned off while the answer was on its way: it goes nowhere.
    if (!responderOn(host)) return no(NOT_RUNNING);
    if (turnedOff()) return no(`refused: ${TURNED_OFF}`);
    if (!sent.ok) return no(redact(sent.why, held));
    const text = redact(sent.text, held);
    // One step only: what a lookup about a looked-up value says is not evidence.
    if (appearsIn(output, found.value, value)) answers.push(text);
    return { ok: true, text };
  }

  /** Decide on a new ask. Nothing here awaits before the log holds it, so caps cannot be raced. */
  function decide(name: string, value: string, reason: string): Promise<ResponderActionRecord> {
    const action = config.actions.find((a) => a.name === name) ?? null;
    const held = nowHeld();
    const entry: ResponderEntry = {
      record: {
        id: newRecordId(),
        action: clip(action?.name ?? redact(name, held), 64),
        value: clip(redact(value, held), 200),
        reason: clip(redact(reason, held), 500),
        at: host.now(),
        state: 'refused',
        detail: null,
        canUndo: false,
      },
      automationId,
      alert,
      action,
      sentAt: null,
      result: null,
    };
    const all = responderEntries(host.store, automationId);
    const here = all.filter((e) => e.alert === alert);
    const settle = (state: 'refused' | 'asking', detail: string): Promise<ResponderActionRecord> => {
      entry.record = { ...entry.record, state, detail };
      // Past the limit it is answered and not kept.
      if (state === 'refused' && here.filter((e) => e.record.state === 'refused').length >= MAX_REFUSED_PER_ALERT) return Promise.resolve({ ...entry.record });
      mine.push(entry.record.id);
      return Promise.resolve(keep(ctx, entry));
    };
    if (turnedOff()) return settle('refused', TURNED_OFF);
    if (!action) return settle('refused', 'there is no action of that name');
    // The person's config now: a change made while this run goes can only narrow it.
    const current = responderConfig(host.store, automationId);
    if (JSON.stringify(current?.actions.find((a) => a.name === name)) !== JSON.stringify(action)) {
      return settle('refused', 'the action changed since this run started');
    }
    const type = valueTypeReason(action.value, value);
    if (type) return settle('refused', type);
    if (!inEvidence(action.value, value)) return settle('refused', 'that value is not in the output or in a lookup about it');
    const shielded = holdsKey(value, held)
      ? 'it is part of a key this host holds'
      : (protectedReason(config.protected, guardOf(held), action.value, value) ?? protectedReason(current!.protected, guardOf(held), action.value, value));
    if (shielded) return settle('refused', shielded);
    if (!ctx.keys[action.keyName]) return settle('refused', `the key \`${action.keyName}\` is not on this host`);
    const forValue = all.filter((e) => e.record.action === action.name && sameValue(action.value, e.record.value, value));
    // Sent and still to be undone, or on its way: a second one would outlive one Undo.
    // Matched on the request, so editing an action's words or caps does not send it again.
    const standing = forValue.find(
      (e) => JSON.stringify(e.action?.run) === JSON.stringify(action.run) && ((e.record.state === 'done' && e.record.canUndo) || inFlight(host.store).has(e.record.id)),
    );
    const existing = standing ?? forValue.find((e) => e.record.state === 'asking' && JSON.stringify(e.action) === JSON.stringify(action));
    if (existing) {
      mine.push(existing.record.id);
      return Promise.resolve({ ...existing.record });
    }
    const sent = all.filter((e) => e.sentAt !== null && e.record.action === action.name);
    const why =
      config.mode === 'ask' || current!.mode === 'ask'
        ? 'every action waits for you'
        : sent.filter((e) => e.alert === alert).length >= action.maxPerAlert
          ? 'over the cap for one alert'
          : sent.filter((e) => e.sentAt! > host.now() - DAY_MS).length >= action.maxPerDay
            ? 'over the cap for one day'
            : null;
    if (why) {
      if (here.filter((e) => e.record.state === 'asking').length >= MAX_ASKING_PER_ALERT) return settle('refused', 'too many already wait for this alert');
      return settle('asking', why);
    }
    mine.push(entry.record.id);
    return perform(ctx, entry);
  }

  async function act(name: string, value: string, reason: string): Promise<ResponderActionRecord> {
    const text = [name, value, reason].map((v) => (typeof v === 'string' ? v : ''));
    if (!responderOn(host)) {
      return { id: newRecordId(), action: clip(text[0]!, 64), value: '', reason: '', at: host.now(), state: 'refused', detail: NOT_RUNNING, canUndo: false };
    }
    // Asked twice in one run: the same answer, sent once.
    const key = JSON.stringify([text[0], text[1]]);
    let done = made.get(key);
    if (!done) made.set(key, (done = decide(text[0]!, text[1]!, text[2]!)));
    const record = await done;
    // A refusal is decided again: a lookup may have found the value since.
    if (record.state === 'refused') made.delete(key);
    return { ...record };
  }

  return {
    tools: Object.freeze({ lookup, act }),
    records: () => {
      const byId = new Map(responderEntries(host.store, automationId).map((e) => [e.record.id, e.record]));
      return [...new Set(mine)].flatMap((id) => (byId.has(id) ? [{ ...byId.get(id)! }] : []));
    },
  };
}

/**
 * What only the person may do. The model is never handed this, and the callers
 * (the approval slice) must have verified that the person asked.
 */
export function responderControls(host: ResponderHost, hooks: ResponderHooks = {}) {
  const find = (recordId: string): { entry: ResponderEntry; ctx: Ctx } => {
    if (!responderOn(host)) throw new Error(NOT_RUNNING);
    const entry = responderEntries(host.store).find((e) => e.record.id === recordId);
    if (!entry) throw new Error('there is no record of that id');
    const keys = responderKeys(host.store, entry.automationId);
    return { entry, ctx: { host, hooks, keys, held: heldBy(host, keys, []) } };
  };

  return {
    records: (automationId?: string): ResponderActionRecord[] => (responderOn(host) ? responderEntries(host.store, automationId).map((e) => ({ ...e.record })) : []),

    /**
     * Send an action that is waiting. The person's yes passes mode and caps,
     * not what is protected now, and not an action changed since it was asked.
     */
    async approve(recordId: string): Promise<ResponderActionRecord> {
      const { entry, ctx } = find(recordId);
      if (entry.record.state !== 'asking') return { ...entry.record };
      const config = responderConfig(host.store, entry.automationId);
      const current = config?.actions.find((a) => a.name === entry.record.action);
      const action = entry.action;
      const why =
        !config || !action || JSON.stringify(current) !== JSON.stringify(action)
          ? 'the action changed since it was asked'
          : holdsKey(entry.record.value, ctx.held)
            ? 'it is part of a key this host holds'
            : (valueTypeReason(action.value, entry.record.value) ?? protectedReason(config.protected, guardOf(ctx.held), action.value, entry.record.value));
      if (why) {
        entry.record = { ...entry.record, state: 'refused', detail: why };
        return keep(ctx, entry);
      }
      return perform(ctx, entry); // leaves `asking` before it awaits, so a second approve sends nothing
    },

    /** Take back an action that was sent. The record stays `done` or `failed` if it does not work. */
    async undo(recordId: string): Promise<ResponderActionRecord> {
      const { entry, ctx } = find(recordId);
      const busy = inFlight(host.store);
      if (!entry.record.canUndo || !entry.action?.undo || busy.has(recordId)) return { ...entry.record };
      busy.add(recordId);
      try {
        const action = entry.action;
        const failed = (detail: string): ResponderActionRecord => {
          entry.record = { ...entry.record, detail: `undo failed: ${redact(detail, ctx.held)}` };
          return keep(ctx, entry);
        };
        const key = ctx.keys[action.keyName]?.secret ?? '';
        const slots: Slots = { value: entry.record.value, record: entry.record.id, result: entry.result };
        let request: ReturnType<typeof buildRequest>;
        try {
          if (action.undoFind) {
            const found = await sendRequest(buildRequest(action.undoFind.request, slots, key), ACTION_MAX_BYTES, hooks.send);
            if (!found.ok) return failed(found.why);
            let answered: unknown;
            try {
              answered = JSON.parse(found.text);
            } catch {
              return failed('the read before it did not answer with JSON'); // its text could echo the key
            }
            const list = dig(answered, action.undoFind.list);
            if (!Array.isArray(list)) return failed('the read before it has no list to look in');
            const where = Object.entries(action.undoFind.where).map(([field, v]) => [field, fillText(v, slots)] as const);
            const matches = list.filter((item) => where.every(([field, v]) => dig(item, field) === v));
            if (matches.length !== 1) return failed(matches.length ? 'more than one thing matches' : 'nothing from this action is there to undo');
            slots.result = matches[0];
          }
          request = buildRequest(action.undo!, slots, key);
        } catch (err) {
          return failed(err instanceof Error ? err.message : String(err));
        }
        if (!responderOn(host)) throw new Error(NOT_RUNNING);
        entry.record = { ...entry.record, detail: 'undo sent; the outcome is not known' };
        saveResponderEntry(host.store, entry, host.now()); // throws: then nothing is sent
        const sent = await sendRequest(request, ACTION_MAX_BYTES, hooks.send);
        if (!sent.ok) return failed(sent.unknown ? `${sent.why}; it may still have happened` : sent.why);
        entry.record = { ...entry.record, state: 'undone', detail: null, canUndo: false };
        return keep(ctx, entry);
      } finally {
        busy.delete(recordId);
      }
    },
  };
}
