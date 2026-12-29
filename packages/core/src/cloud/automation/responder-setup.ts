/**
 * What the person approves for an automation's responder, and what the Mac
 * sends the cloud host about it (docs/system/cloud-automations-responder-setup.md).
 * Both sides use this: the Mac signs with its device key, the host checks the
 * signature against its owner's key and every field again.
 */
import { canonicalJson, utf8 } from '../encoding.js';
import { LINE_PREFIX, signLine, verifyLine } from '../keys.js';
import { AUTOMATION_ID, KEY_VALUE_MAX_CHARS } from './grant.js';
import { parseResponderConfig, ResponderConfigError, type ResponderHostConfig } from './responder-config.js';
import { MODEL_KEY } from './responder-model-key.js';
import { valueTypeReason } from './responder-values.js';

export { MODEL_KEY };

/** Entries of each kind on the protected list. */
export const PROTECTED_MAX = 500;
export const CALLS_PER_DAY_MAX = 500;

const MODEL = /^claude-[a-z0-9][a-z0-9.-]{0,80}$/;
const KEY_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
/** Control, format and default-ignorable characters: they can make a request read as another. */
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\p{Cf}\p{Default_Ignorable_Code_Point}]/u;

/** A key the responder holds: its name, and the vendor's id of it so it is never acted on. */
export interface ResponderKeyRef {
  name: string;
  id: string | null;
}

export interface ResponderSetup {
  /** The command automation. */
  id: string;
  config: ResponderHostConfig;
  /** The model key and each key a tool names, sorted by name. */
  keys: ResponderKeyRef[];
}

/** The person's approval of one setup for one cloud host. */
export interface SignedResponder {
  setup: ResponderSetup;
  /** The cloud host's identity key. */
  host: string;
  /** The Mac's device key. */
  signer: string;
  at: number;
  /** When it was last turned off before this approval, or 0. A host that missed that applies it first. */
  off: number;
  sig: string;
}

export type ResponderCommand =
  /** A new or changed approval, with every key it names. */
  | { cmd: 'responder-put'; approval: SignedResponder; keys: Record<string, string> }
  /** Turned off. `at`: when. No approval from before it is taken again. */
  | { cmd: 'responder-off'; id: string; at: number };

export interface HostResponderRow {
  id: string;
  /** When the held approval was made. */
  approvedAt: number;
  ready: boolean;
  /** Why not: what the host does not hold. */
  missing: string[];
  /** What it did that Undo still stands for, newest first: what turning it off gives up. */
  inForce: { action: string; value: string }[];
  /** Further such actions, not listed. */
  inForceMore: number;
}

export const isResponderCommand = (command: unknown): command is ResponderCommand => {
  const cmd = (command as { cmd?: unknown } | null)?.cmd;
  return cmd === 'responder-put' || cmd === 'responder-off';
};

/** Every key a config needs. */
export const keyNamesOf = (config: ResponderHostConfig): string[] =>
  [...new Set([MODEL_KEY, ...config.actions.map((a) => a.keyName), ...config.lookups.map((l) => l.keyName)])].sort();

/** Why this is not a key value the host will hold, or null. */
export function keyValueProblem(value: unknown): string | null {
  if (typeof value !== 'string' || value.length < 8 || !/^[\x21-\x7e]+$/.test(value)) {
    return 'not a key: at least 8 characters, no spaces';
  }
  return value.length > KEY_VALUE_MAX_CHARS ? 'too long' : null;
}

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new ResponderConfigError(what);
}

/** No string anywhere may hide characters. Only a request body may have line breaks. */
function plainStrings(value: unknown, at: string): void {
  if (typeof value === 'string') {
    need(!HIDDEN.test(value), `${at} has hidden or control characters`);
    need(at === 'body' || !/[\n\t]/.test(value), `${at} has a line break or tab`);
  } else if (Array.isArray(value)) value.forEach((item) => plainStrings(item, at));
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      plainStrings(key, at);
      plainStrings(item, key);
    }
  }
}

/** A setup as given, every field checked and nothing extra, or a `ResponderConfigError`. */
export function parseResponderSetup(raw: unknown): ResponderSetup {
  need(raw && typeof raw === 'object', 'it is not a setup');
  const s = raw as ResponderSetup;
  need(typeof s.id === 'string' && AUTOMATION_ID.test(s.id), 'that is not an automation id');
  plainStrings(s.config, 'the config');
  const config = parseResponderConfig(structuredClone(s.config));
  need(MODEL.test(config.model), `\`${String(config.model).slice(0, 80)}\` is not a model id`);
  need(config.maxCallsPerDay >= 1 && config.maxCallsPerDay <= CALLS_PER_DAY_MAX, `model calls a day is 1 to ${CALLS_PER_DAY_MAX}`);
  for (const list of Object.values(config.protected)) need(list.length <= PROTECTED_MAX, `the protected list has more than ${PROTECTED_MAX} of one kind`);
  need(Array.isArray(s.keys), 'it lists no keys');
  const keys = s.keys.map((k): ResponderKeyRef => {
    need(k && typeof k.name === 'string' && KEY_NAME.test(k.name), 'a key has no plain name');
    // A mistyped id protects nothing, so it has to read as one.
    need(k.id === null || (typeof k.id === 'string' && !valueTypeReason('key', k.id)), `the vendor id of \`${k.name}\` is not a key id`);
    return { name: k.name, id: k.id };
  });
  need(canonicalJson(keys.map((k) => k.name)) === canonicalJson(keyNamesOf(config)), 'the keys are not the ones its tools name');
  const clean: ResponderSetup = { id: s.id, config, keys };
  need(canonicalJson(clean) === canonicalJson(s), 'it has a field it may not');
  return clean;
}

/** A key typed into a request would be stored, shown and logged as part of it. */
export function keyInConfig(config: ResponderHostConfig, secrets: Record<string, string>): string | undefined {
  const text = JSON.stringify(config);
  return Object.entries(secrets).find(([, value]) => value && text.includes(value))?.[0];
}

/**
 * Why these key values cannot go with this setup, or null. The Mac asks before
 * the person is shown it, and the host again before it keeps it.
 */
export function secretsProblem(setup: ResponderSetup, secrets: Record<string, string>): string | null {
  const leaked = keyInConfig(setup.config, secrets);
  if (leaked) return `The value of ${leaked} is written into a request or a list. Put {key} where the key goes.`;
  const values = Object.values(secrets).filter(Boolean);
  const model = secrets[MODEL_KEY];
  for (const { name, id } of setup.keys) {
    // A vendor id is kept and shown as written.
    if (id && values.some((value) => id.includes(value))) {
      return `The vendor id of ${name} holds a key. Give the id the vendor shows for it, not the key.`;
    }
    if (name !== MODEL_KEY && model && secrets[name]?.includes(model)) return `${name} holds the model key. Give it a key of its own.`;
  }
  return null;
}

const signedBytes = (s: Pick<SignedResponder, 'setup' | 'host' | 'at' | 'off'>) =>
  utf8(canonicalJson({ v: 1, kind: 'responder', host: s.host, at: s.at, off: s.off, setup: s.setup }));

export function signResponder(
  device: { secretKey: string; publicKey: string },
  input: { setup: ResponderSetup; host: string; at: number; off?: number },
): SignedResponder {
  const made = { ...input, off: input.off ?? 0 };
  return { ...made, signer: device.publicKey, sig: signLine(device.secretKey, LINE_PREFIX.automation, signedBytes(made)) };
}

/** The setup, when this key signed exactly it for this host. */
export function verifyResponder(raw: unknown, expect: { signer: string; host: string }): ResponderSetup | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as SignedResponder;
  if (s.signer !== expect.signer || s.host !== expect.host || !Number.isSafeInteger(s.at) || !Number.isSafeInteger(s.off) || typeof s.sig !== 'string') return null;
  try {
    const setup = parseResponderSetup(s.setup);
    return verifyLine(expect.signer, LINE_PREFIX.automation, signedBytes({ setup, host: s.host, at: s.at, off: s.off }), s.sig) ? setup : null;
  } catch {
    return null;
  }
}
