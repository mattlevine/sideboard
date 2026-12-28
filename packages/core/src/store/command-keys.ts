/**
 * A command automation's keys: added by the person in the app, encrypted like
 * connector tokens, and handed to that one command. No tool or CLI command
 * reads or writes them. A file of its own, so an older build that saves
 * `secrets.json` cannot drop them.
 */
import { join } from 'node:path';
import { appDataDir } from './paths.js';
import { readSecureJson, writeSecureJson } from './secure-file.js';

type KeyStore = Record<string, Record<string, string>>;

export function commandKeysPath(): string {
  return join(appDataDir(), 'command-keys.json');
}

function readAll(): KeyStore {
  const parsed = readSecureJson<KeyStore>(commandKeysPath());
  return parsed && typeof parsed === 'object' ? parsed : {};
}

export function readCommandKeys(id: string): Record<string, string> {
  return readAll()[id] ?? {};
}

export function setCommandKeys(id: string, values: Record<string, string>): void {
  if (!Object.keys(values).length) return;
  const all = readAll();
  all[id] = { ...all[id], ...values };
  writeSecureJson(commandKeysPath(), all);
}

/** Drop the values no kept version names. */
export function keepCommandKeys(id: string, names: ReadonlySet<string>): void {
  const all = readAll();
  const mine = all[id];
  if (!mine) return;
  const kept = Object.entries(mine).filter(([name]) => names.has(name));
  if (kept.length === Object.keys(mine).length) return;
  if (kept.length) all[id] = Object.fromEntries(kept);
  else delete all[id];
  writeSecureJson(commandKeysPath(), all);
}

/** A script that prints its environment must not put a key in a chat. */
export function redactKeys(text: string, keys: Record<string, string>): string {
  let out = text;
  for (const [name, value] of Object.entries(keys)) {
    if (value.length >= 6) out = out.split(value).join(`[key ${name}]`);
  }
  return out;
}
