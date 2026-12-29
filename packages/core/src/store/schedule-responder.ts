/**
 * This Mac's record of each automation's responder
 * (docs/system/cloud-automations-responder-setup.md): the signed approval and
 * the key expiry dates in one file, the keys encrypted like connector tokens in
 * another. The approval's signature covers what the responder may do and the
 * app's seal covers the signature and the keys, so an edit to either file sends
 * nothing.
 * No tool or CLI command reads or writes them.
 */
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { SignedResponder } from '../cloud/automation/responder-setup.js';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';
import { readSecureJson, writeSecureJson } from './secure-file.js';

export interface ResponderRecord {
  /** The command automation. */
  id: string;
  approval: SignedResponder | null;
  /** The desktop app's mark on `approval`. */
  seal: string;
  /** Expiry date (`YYYY-MM-DD`) of each key. */
  keyExpiry: Record<string, string>;
  /** Turned off, and the host's copy not yet deleted. */
  removed: boolean;
  /** When it was turned off. */
  offAt?: number;
}

export const responderRecordsPath = (): string => join(appDataDir(), 'automation-responder.json');
export const responderSecretsPath = (): string => join(appDataDir(), 'responder-secrets.json');

export function readResponderRecords(): ResponderRecord[] {
  const path = responderRecordsPath();
  if (!existsSync(path)) return [];
  // Unreadable JSON holds no approval: it reads as a lost file, so the host's copies are turned off.
  let parsed: { rows?: unknown } = {};
  const text = readFileSync(path, 'utf8');
  try {
    parsed = (JSON.parse(text) ?? {}) as { rows?: unknown };
  } catch {
    // Falls through as empty.
  }
  return (Array.isArray(parsed.rows) ? (parsed.rows as ResponderRecord[]) : [])
    .filter((row) => row && typeof row.id === 'string')
    .map((row) => ({
      id: row.id,
      approval: row.approval ?? null,
      seal: typeof row.seal === 'string' ? row.seal : '',
      keyExpiry: row.keyExpiry ?? {},
      removed: row.removed === true,
      ...(Number.isSafeInteger(row.offAt) ? { offAt: row.offAt } : {}),
    }));
}

function write(rows: ResponderRecord[]): void {
  const path = responderRecordsPath();
  const tmp = `${path}.${process.pid}.tmp`;
  writePrivateFile(tmp, `${JSON.stringify({ rows }, null, 2)}\n`);
  renameSync(tmp, path);
}

export const responderRecord = (id: string): ResponderRecord | null => readResponderRecords().find((row) => row.id === id) ?? null;

export function putResponderRecord(record: ResponderRecord): void {
  write([...readResponderRecords().filter((row) => row.id !== record.id), record]);
}

export function dropResponderRecord(id: string): void {
  const rows = readResponderRecords();
  if (rows.some((row) => row.id === id)) write(rows.filter((row) => row.id !== id));
}

type SecretStore = Record<string, Record<string, string>>;

function readAll(): SecretStore {
  const parsed = readSecureJson<SecretStore>(responderSecretsPath());
  return parsed && typeof parsed === 'object' ? parsed : {};
}

export const readResponderSecrets = (id: string): Record<string, string> => readAll()[id] ?? {};

/** Replace one automation's keys; none removes them. */
export function setResponderSecrets(id: string, values: Record<string, string>): void {
  const all = readAll();
  if (Object.keys(values).length) all[id] = values;
  else if (all[id]) delete all[id];
  else return;
  writeSecureJson(responderSecretsPath(), all);
}
