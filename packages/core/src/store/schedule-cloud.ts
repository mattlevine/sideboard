/**
 * This Mac's record of which command automations have cloud runs
 * (docs/system/cloud-automations-grant.md): the signed approval, the expiry
 * dates the person typed, and which stops the host has yet to hear. No key
 * values. The approval's signature covers what is sent and the app's seal covers
 * the signature, so an edit to this file sends nothing more.
 */
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { SignedGrant } from '../cloud/automation/grant.js';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';

export interface CloudRunsRecord {
  /** The command automation. */
  id: string;
  approval: SignedGrant | null;
  /** When the last approval was signed. Kept through a stop, so what follows is signed later (0: never). */
  signedAt: number;
  /** The desktop app's mark on `approval`. */
  seal: string;
  /** Expiry date (`YYYY-MM-DD`) of each key that has one. */
  keyExpiry: Record<string, string>;
  /** Stopped, and the host's copy not yet deleted. */
  removed: boolean;
  /** Expiry warnings already raised, as `KEY:date`. */
  warned: string[];
  /**
   * The grant the host last said it can run: what this Mac asks the host for
   * before firing, the host reachable or not. Kept while a stop is unsent.
   */
  hostGrant?: SignedGrant['grant'] | null;
}

export interface CloudRunsFile {
  /** The cloud host that said it can run automations. Null: nothing about them is shown. */
  supportedHost: string | null;
  rows: CloudRunsRecord[];
}

export function cloudRunsPath(): string {
  return join(appDataDir(), 'automation-cloud.json');
}

export function readCloudRuns(): CloudRunsFile {
  const path = cloudRunsPath();
  if (!existsSync(path)) return { supportedHost: null, rows: [] };
  // Unreadable JSON holds no approval: it reads as a lost file, so the host's copies are removed.
  let parsed: Partial<CloudRunsFile> = {};
  const text = readFileSync(path, 'utf8');
  try {
    parsed = (JSON.parse(text) ?? {}) as Partial<CloudRunsFile>;
  } catch {
    // Falls through as empty.
  }
  return {
    supportedHost: typeof parsed.supportedHost === 'string' ? parsed.supportedHost : null,
    rows: (Array.isArray(parsed.rows) ? parsed.rows : [])
      .filter((row) => row && typeof row.id === 'string')
      .map((row) => ({
        id: row.id,
        approval: row.approval ?? null,
        signedAt: Number.isSafeInteger(row.signedAt) ? row.signedAt : (row.approval?.at ?? 0),
        seal: typeof row.seal === 'string' ? row.seal : '',
        keyExpiry: row.keyExpiry ?? {},
        removed: row.removed === true,
        warned: Array.isArray(row.warned) ? row.warned : [],
        ...(row.hostGrant ? { hostGrant: row.hostGrant } : {}),
      })),
  };
}

function write(file: CloudRunsFile): void {
  const path = cloudRunsPath();
  const tmp = `${path}.${process.pid}.tmp`;
  writePrivateFile(tmp, `${JSON.stringify(file, null, 2)}\n`);
  renameSync(tmp, path);
}

export function setCloudRunsHost(host: string | null): boolean {
  const file = readCloudRuns();
  if (file.supportedHost === host) return false;
  write({ ...file, supportedHost: host });
  return true;
}

export function cloudRunsRecord(id: string): CloudRunsRecord | null {
  return readCloudRuns().rows.find((row) => row.id === id) ?? null;
}

export function putCloudRunsRecord(record: CloudRunsRecord): void {
  const file = readCloudRuns();
  write({ ...file, rows: [...file.rows.filter((row) => row.id !== record.id), record] });
}

export function dropCloudRunsRecord(id: string): void {
  const file = readCloudRuns();
  if (file.rows.some((row) => row.id === id)) write({ ...file, rows: file.rows.filter((row) => row.id !== id) });
}
