/**
 * What the responder keeps on the cloud host
 * (docs/system/cloud-automations-actions.md): its own keys, and the log of
 * what it did or asked to do. Two files sealed under the vault key and wiped
 * by Lock. A key here is never a vault item, so no launch, machine or run can
 * be given it.
 */
import type { ResponderHostAction, ResponderHostConfig } from '../automation/responder-config.js';
import type { SignedResponder } from '../automation/responder-setup.js';
import type { ResponderActionRecord } from '../automation/responder-types.js';
import { RESPONDER_KEYS_FILE, RESPONDER_LOG_FILE, type CloudHostStore } from './host-store.js';

/** A responder key. `id` is the vendor's id of it, so it is never acted on. */
export type ResponderKey = { secret: string; id?: string };
export type ResponderKeys = Record<string, ResponderKey>;

export type ResponderEntry = {
  record: ResponderActionRecord;
  automationId: string;
  /** Which alert it came from: per-alert caps count by this. */
  alert: string;
  /** The action as it was when asked, so approve and undo do what was shown. Null for an unknown name. */
  action: ResponderHostAction | null;
  /** When a request went out; caps count by it. */
  sentAt: number | null;
  /** The response fields the undo reads. */
  result: Record<string, unknown> | null;
  /** The request left and no answer says what came of it. */
  unsure?: true;
};

type Lookups = Record<string, { count: number; at: number }>;
type LogFile = {
  entries: ResponderEntry[];
  configs: Record<string, ResponderHostConfig>;
  lookups?: Lookups;
  /** The owner Mac's signed approvals (host-responder-setup.ts). */
  setups?: Record<string, SignedResponder>;
  /** How often each automation's responder was turned off: a run from before the last time sends nothing. */
  offs?: Record<string, number>;
};

/** Entries kept per automation, past what is waiting and what still counts toward a day's cap. */
export const RESPONDER_LOG_KEPT = 500;
const DAY_MS = 24 * 3_600_000;
const AUTOMATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const MIN_SECRET = 8;
export const TURNED_OFF = 'the responder was turned off';

function automation(id: string): string {
  if (!AUTOMATION_ID.test(id)) throw new Error('that is not an automation id');
  return id;
}

export function responderKeys(store: CloudHostStore, automationId: string): ResponderKeys {
  return store.readSealed<Record<string, ResponderKeys>>(RESPONDER_KEYS_FILE)?.[automation(automationId)] ?? {};
}

/** Every automation's responder keys: none of them is ever acted on or shown, whichever run this is. */
export const allResponderKeys = (store: CloudHostStore): ResponderKeys[] => Object.values(store.readSealed<Record<string, ResponderKeys>>(RESPONDER_KEYS_FILE) ?? {});

/** Replace one automation's responder keys; an empty set removes them. */
export function setResponderKeys(store: CloudHostStore, automationId: string, keys: ResponderKeys): void {
  for (const [name, key] of Object.entries(keys)) {
    if (key.secret.length < MIN_SECRET || !/^[\x21-\x7e]+$/.test(key.secret)) throw new Error(`the key \`${name}\` is not a key`);
  }
  const all = { ...store.readSealed<Record<string, ResponderKeys>>(RESPONDER_KEYS_FILE) };
  if (Object.keys(keys).length) all[automation(automationId)] = keys;
  else delete all[automation(automationId)];
  store.writeSealed(RESPONDER_KEYS_FILE, all);
}

function readLog(store: CloudHostStore): LogFile {
  return store.readSealed<LogFile>(RESPONDER_LOG_FILE) ?? { entries: [], configs: {} };
}

export const responderEntries = (store: CloudHostStore, automationId?: string): ResponderEntry[] =>
  readLog(store).entries.filter((e) => automationId === undefined || e.automationId === automationId);

/** Refusals go first, then the oldest; never an ask, or one a day's cap still counts. */
function trim(entries: ResponderEntry[], automationId: string, now: number): ResponderEntry[] {
  let over = entries.filter((e) => e.automationId === automationId).length - RESPONDER_LOG_KEPT;
  if (over <= 0) return entries;
  const droppable = entries.filter((e) => e.automationId === automationId && e.record.state !== 'asking' && (e.sentAt === null || e.sentAt < now - DAY_MS));
  const order = [...droppable.filter((e) => e.record.state === 'refused'), ...droppable.filter((e) => e.record.state !== 'refused')];
  const gone = new Set(order.slice(0, over));
  return entries.filter((e) => !gone.has(e));
}

/** Add an entry, or replace the one with its record id. */
export function saveResponderEntry(store: CloudHostStore, entry: ResponderEntry, now: number): void {
  const log = readLog(store);
  const at = log.entries.findIndex((e) => e.record.id === entry.record.id);
  if (at >= 0) log.entries[at] = entry;
  else log.entries = trim([...log.entries, entry], entry.automationId, now);
  store.writeSealed(RESPONDER_LOG_FILE, log);
}

/**
 * Take one of an alert's lookups, or false when it has had `max`. Counted on
 * disk before the request, so a restart does not give them back.
 */
export function takeResponderLookup(store: CloudHostStore, key: [automationId: string, alert: string, name: string], max: number, now: number): boolean {
  const log = readLog(store);
  const lookups = Object.fromEntries(Object.entries(log.lookups ?? {}).filter(([, l]) => l.at > now - DAY_MS));
  const id = JSON.stringify(key);
  const count = lookups[id]?.count ?? 0;
  if (count >= max) return false;
  log.lookups = { ...lookups, [id]: { count: count + 1, at: now } };
  store.writeSealed(RESPONDER_LOG_FILE, log);
  return true;
}

/** The latest config of an automation: what an approval is checked against. */
export const responderConfig = (store: CloudHostStore, automationId: string): ResponderHostConfig | null =>
  readLog(store).configs[automation(automationId)] ?? null;

export function saveResponderConfig(store: CloudHostStore, automationId: string, config: ResponderHostConfig): void {
  const log = readLog(store);
  // An approved setup is the only config: a run that started before a change, or before a turn-off, cannot put the old one back.
  if (log.setups?.[automation(automationId)] || log.offs?.[automationId]) return;
  if (JSON.stringify(log.configs[automationId]) === JSON.stringify(config)) return;
  log.configs[automationId] = config;
  store.writeSealed(RESPONDER_LOG_FILE, log);
}

export const responderSetups = (store: CloudHostStore): Record<string, SignedResponder> => readLog(store).setups ?? {};

/** Replaces the config at once, so what it newly protects applies to actions already waiting. */
export function saveResponderSetup(store: CloudHostStore, automationId: string, signed: SignedResponder): void {
  const log = readLog(store);
  log.setups = { ...log.setups, [automation(automationId)]: signed };
  log.configs[automationId] = signed.setup.config;
  store.writeSealed(RESPONDER_LOG_FILE, log);
}

export const responderOffs = (store: CloudHostStore, automationId: string): number => readLog(store).offs?.[automation(automationId)] ?? 0;

/** Turned off: the config goes, and what was waiting is refused for good, so turning it on again does not bring it back. */
export function endResponder(store: CloudHostStore, automationId: string): void {
  const log = readLog(store);
  delete log.setups?.[automation(automationId)];
  delete log.configs[automationId];
  log.offs = { ...log.offs, [automationId]: (log.offs?.[automationId] ?? 0) + 1 };
  log.entries = log.entries.map((e) =>
    e.automationId === automationId && e.record.state === 'asking' ? { ...e, record: { ...e.record, state: 'refused', detail: TURNED_OFF } } : e,
  );
  store.writeSealed(RESPONDER_LOG_FILE, log);
}
