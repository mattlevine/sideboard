/**
 * The responder's hands on the cloud host
 * (docs/system/cloud-automations-actions.md): the two things a model may ask
 * for (`lookup`, `act`), and the two only the person may (`approve`, `undo`).
 *
 * The model names a tool, a value and a reason. Everything else is fixed by
 * the person, and every check that fails means no request.
 */
import { createHash } from 'node:crypto';
import { parseResponderConfig, type ResponderHostAction, type ResponderHostConfig } from '../automation/responder-config.js';
import { ACTION_MAX_BYTES, buildRequest, dig, fillText, LOOKUP_MAX_BYTES, sendRequest, type Slots } from '../automation/responder-request.js';
import type { ResponderActionRecord, ResponderTools, ResponderValueType } from '../automation/responder-types.js';
import { appearsIn, protectedReason, sameValue, valueTypeReason } from '../automation/responder-values.js';
import { mayHold, type Holds } from './host-responder-check.js';
import {
  responderConfig,
  responderEntries,
  responderKeys,
  responderOffs,
  responderSetups,
  saveResponderConfig,
  saveResponderEntry,
  takeResponderLookup,
  TURNED_OFF,
  type ResponderEntry,
} from './host-responder-store.js';
import {
  DAY_MS,
  IN_FORCE,
  MAX_ASKING_PER_ALERT,
  MAX_REFUSED_PER_ALERT,
  NOT_CHECKED,
  NOT_RUNNING,
  ask,
  clip,
  found,
  gone,
  guardOf,
  heldBy,
  holdsKey,
  inFlight,
  keep,
  newRecordId,
  perform,
  redact,
  responderOn,
  sameAsk,
  type Ctx,
  type Held,
  type ResponderHooks,
  type ResponderHost,
  type ResponderRun,
} from './host-responder-send.js';

export { responderOn } from './host-responder-send.js';
export type { ResponderHooks, ResponderHost, ResponderRun } from './host-responder-send.js';

export interface Responder {
  /** All the model call is given. */
  tools: ResponderTools;
  /** The actions of this run, as they stand. */
  records(): ResponderActionRecord[];
  /** Ask the vendor about earlier records that may still hold, and correct them. Those not answered are `unknown`. */
  verify(recordIds: readonly string[]): Promise<Map<string, Holds>>;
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

  /**
   * Decide on a new ask. Nothing here awaits before the log holds it, so caps
   * cannot be raced. With no `checked` yet and something sent before, it says
   * what to ask the vendor about, having written nothing.
   */
  function decide(
    name: string,
    value: string,
    reason: string,
    checked: Map<string, Holds> | null,
  ): { record: Promise<ResponderActionRecord> } | { ask: ResponderEntry[]; action: ResponderHostAction } {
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
    const settle = (state: 'refused' | 'asking', detail: string): { record: Promise<ResponderActionRecord> } => {
      entry.record = { ...entry.record, state, detail };
      // Past the limit it is answered and not kept.
      if (state === 'refused' && here.filter((e) => e.record.state === 'refused').length >= MAX_REFUSED_PER_ALERT) return { record: Promise.resolve({ ...entry.record }) };
      mine.push(entry.record.id);
      return { record: Promise.resolve(keep(ctx, entry)) };
    };
    const same = (held: ResponderEntry, detail = held.record.detail): { record: Promise<ResponderActionRecord> } => {
      mine.push(held.record.id);
      return { record: Promise.resolve({ ...held.record, detail }) };
    };
    const askPerson = (why: string): { record: Promise<ResponderActionRecord> } =>
      here.filter((e) => e.record.state === 'asking').length >= MAX_ASKING_PER_ALERT ? settle('refused', 'too many already wait for this alert') : settle('asking', why);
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
    // On its way: a second one would outlive one Undo.
    const flying = forValue.find((e) => sameAsk(e, action, value) && inFlight(host.store).has(e.record.id));
    if (flying) return same(flying);
    // Sent before: only the vendor can say whether it still holds.
    const before = forValue.filter((e) => sameAsk(e, action, value) && mayHold(e));
    if (before.length && !checked) return { ask: before, action };
    const standing = [...before].reverse().find((e) => checked!.get(e.record.id) === 'yes');
    if (standing) {
      found(ctx, standing);
      return same(standing, IN_FORCE);
    }
    for (const old of before) if (checked!.get(old.record.id) === 'no') gone(ctx, old);
    const waiting = forValue.find((e) => e.record.state === 'asking' && JSON.stringify(e.action) === JSON.stringify(action));
    if (waiting) return same(waiting);
    if (before.some((e) => checked!.get(e.record.id) !== 'no')) return askPerson(NOT_CHECKED);
    const sent = all.filter((e) => e.sentAt !== null && e.record.action === action.name);
    const why =
      config.mode === 'ask' || current!.mode === 'ask'
        ? 'every action waits for you'
        : sent.filter((e) => e.alert === alert).length >= action.maxPerAlert
          ? 'over the cap for one alert'
          : sent.filter((e) => e.sentAt! > host.now() - DAY_MS).length >= action.maxPerDay
            ? 'over the cap for one day'
            : null;
    if (why) return askPerson(why);
    mine.push(entry.record.id);
    return { record: perform(ctx, entry) };
  }

  async function decided(name: string, value: string, reason: string): Promise<ResponderActionRecord> {
    const first = decide(name, value, reason, null);
    if ('record' in first) return first.record;
    const checked = await ask(ctx, first.ask, first.action);
    if (!responderOn(host) || run.go?.() === false) {
      return { id: newRecordId(), action: clip(name, 64), value: '', reason: '', at: host.now(), state: 'refused', detail: NOT_RUNNING, canUndo: false };
    }
    const second = decide(name, value, reason, checked);
    // The second pass has its answers, so it never asks again.
    return 'record' in second ? second.record : Promise.reject(new Error(NOT_CHECKED));
  }

  async function verify(recordIds: readonly string[]): Promise<Map<string, Holds>> {
    const answers = new Map<string, Holds>();
    for (const id of recordIds) {
      const read = () => responderEntries(host.store, automationId).find((e) => e.record.id === id);
      const entry = read();
      if (!entry?.action || !mayHold(entry) || turnedOff() || !responderOn(host) || run.go?.() === false) continue;
      const action = config.actions.find((a) => sameAsk(entry, a, entry.record.value)) ?? entry.action;
      const answer = (await ask(ctx, [entry], action)).get(id)!;
      // Read again: the person may have undone it meanwhile.
      const now = read();
      if (!now || !mayHold(now) || turnedOff() || !responderOn(host)) continue;
      if (answer === 'yes') found(ctx, now);
      if (answer === 'no') gone(ctx, now);
      answers.set(id, answer);
    }
    return answers;
  }

  async function act(name: string, value: string, reason: string): Promise<ResponderActionRecord> {
    const text = [name, value, reason].map((v) => (typeof v === 'string' ? v : ''));
    if (!responderOn(host)) {
      return { id: newRecordId(), action: clip(text[0]!, 64), value: '', reason: '', at: host.now(), state: 'refused', detail: NOT_RUNNING, canUndo: false };
    }
    // Asked twice in one run: the same answer, sent once.
    const key = JSON.stringify([text[0], text[1]]);
    let done = made.get(key);
    if (!done) made.set(key, (done = decided(text[0]!, text[1]!, text[2]!)));
    const record = await done;
    // A refusal is decided again: a lookup may have found the value since.
    if (record.state === 'refused') made.delete(key);
    return { ...record };
  }

  return {
    tools: Object.freeze({ lookup, act }),
    verify,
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
    async approve(recordId: string, checked: Map<string, Holds> | null = null): Promise<ResponderActionRecord> {
      const { entry, ctx } = find(recordId);
      const busy = inFlight(host.store);
      if (entry.record.state !== 'asking' || busy.has(recordId)) return { ...entry.record };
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
      const before = responderEntries(host.store, entry.automationId).filter((e) => e.record.id !== recordId && sameAsk(e, action!, entry.record.value) && mayHold(e));
      if (before.length && !checked) {
        // Held meanwhile, so a second approve sends nothing.
        busy.add(recordId);
        let answers: Map<string, Holds>;
        try {
          answers = await ask(ctx, before, action!);
        } finally {
          busy.delete(recordId);
        }
        return this.approve(recordId, answers); // everything is checked again
      }
      const standing = [...before].reverse().find((e) => checked!.get(e.record.id) === 'yes');
      if (standing) {
        found(ctx, standing);
        entry.record = { ...entry.record, state: 'refused', detail: IN_FORCE };
        return keep(ctx, entry);
      }
      for (const old of before) if (checked!.get(old.record.id) === 'no') gone(ctx, old);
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
        if (!key) {
          const detail = responderSetups(host.store)[entry.automationId]
            ? `cannot be undone from here: the key \`${action.keyName}\` is not on your cloud host. Undo it at the vendor.`
            : 'cannot be undone from here: the responder was turned off and its keys were deleted. Undo it at the vendor.';
          entry.record = { ...entry.record, detail };
          return keep(ctx, entry);
        }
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
