/**
 * This Mac's record of the prompt automations the cloud also runs
 * (docs/system/cloud-automations-prompts.md), in a file of its own beside
 * `automation-cloud.json`. Nothing writes an approval yet.
 */
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { PromptCloudRecord } from '../cloud/automation/prompt-types.js';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';

export function promptCloudPath(): string {
  return join(appDataDir(), 'automation-prompt-cloud.json');
}

export function readPromptCloudRecords(): PromptCloudRecord[] {
  const path = promptCloudPath();
  if (!existsSync(path)) return [];
  // Unreadable JSON holds no approval: it reads as a lost file, as the command record does.
  let rows: unknown;
  const text = readFileSync(path, 'utf8');
  try {
    rows = (JSON.parse(text) as { rows?: unknown } | null)?.rows;
  } catch {
    return [];
  }
  return (Array.isArray(rows) ? (rows as PromptCloudRecord[]) : [])
    .filter((row) => row && typeof row.id === 'string')
    .map((row) => ({
      id: row.id,
      approval: row.approval ?? null,
      signedAt: Number.isSafeInteger(row.signedAt) ? row.signedAt : (row.approval?.at ?? 0),
      seal: typeof row.seal === 'string' ? row.seal : '',
      removed: row.removed === true,
      ...(row.hostSpec ? { hostSpec: row.hostSpec } : {}),
    }));
}

export function putPromptCloudRecord(record: PromptCloudRecord): void {
  const rows = [...readPromptCloudRecords().filter((row) => row.id !== record.id), record];
  const path = promptCloudPath();
  const tmp = `${path}.${process.pid}.tmp`;
  writePrivateFile(tmp, `${JSON.stringify({ rows }, null, 2)}\n`);
  renameSync(tmp, path);
}
