/**
 * A command automation's keys: added by the person in the app, encrypted like
 * connector tokens, and handed to that one command. No tool or CLI command
 * reads or writes them. A file of its own, so an older build that saves
 * `secrets.json` cannot drop them.
 */
import { join } from 'node:path';
import { loadAppSettings } from './app-settings.js';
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

/** A label and the value it stands for. */
export type Secret = readonly [name: string, value: string];

/**
 * Everything to keep out of a command's output: its own keys, the connected
 * Vercel and Supabase tokens and the saved Settings → Environment keys, both as
 * saved and as `env` (a shell value wins over a saved one) holds them.
 */
export function commandSecrets(keys: Record<string, string>, env: NodeJS.ProcessEnv = process.env): Secret[] {
  const { environment, integrations } = loadAppSettings();
  const saved: Secret[] = [
    ...Object.entries(environment),
    ['VERCEL_TOKEN', integrations.vercelToken?.trim() ?? ''],
    ['SUPABASE_ACCESS_TOKEN', integrations.supabaseAccessToken?.trim() ?? ''],
  ];
  const live = saved.map(([name]): Secret => [name, env[name] ?? '']);
  return [...Object.entries(keys), ...saved, ...live];
}

/** A script that prints its environment must not put a key in a chat. */
export function redactKeys(text: string, secrets: readonly Secret[]): string {
  let out = text;
  // Longest first, so a value that contains another goes whole.
  for (const [name, value] of [...secrets].sort((a, b) => b[1].length - a[1].length)) {
    if (value.length >= 6) out = out.split(value).join(`[key ${name}]`);
  }
  return out;
}
