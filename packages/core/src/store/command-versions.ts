/**
 * The version of an automation that was confirmed before the current one, so
 * Restore is one step. It may be a command or a prompt: an automation can
 * change from one to the other.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SealedFields } from './command-definition.js';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';
import type { ScheduledTask } from './schedules.js';

export type AutomationVersion =
  | { kind: 'command'; row: SealedFields & { seal: string } }
  | { kind: 'prompt'; schedule: ScheduledTask };

export function commandVersionsPath(): string {
  return join(appDataDir(), 'command-versions.json');
}

function readAll(): Record<string, AutomationVersion> {
  const path = commandVersionsPath();
  if (!existsSync(path)) return {};
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, AutomationVersion>) : {};
}

function writeAll(rows: Record<string, AutomationVersion>): void {
  writePrivateFile(commandVersionsPath(), `${JSON.stringify(rows, null, 2)}\n`);
}

export function readPreviousVersion(id: string): AutomationVersion | null {
  return readAll()[id] ?? null;
}

export function savePreviousVersion(id: string, version: AutomationVersion): void {
  writeAll({ ...readAll(), [id]: version });
}

export function removePreviousVersion(id: string): void {
  const all = readAll();
  if (!(id in all)) return;
  delete all[id];
  writeAll(all);
}

/** Which automations have a version to restore, and what kind it is. */
export function listPreviousKinds(): Record<string, AutomationVersion['kind']> {
  try {
    return Object.fromEntries(Object.entries(readAll()).map(([id, version]) => [id, version.kind]));
  } catch {
    return {};
  }
}
