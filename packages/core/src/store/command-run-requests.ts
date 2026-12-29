/**
 * "Run now" from outside the app. A request only names an automation: the app
 * runs the version the person confirmed, and checks its seal as always.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';

/** A request the app was not open to take is forgotten. */
const FRESH_MS = 5 * 60_000;

export function commandRunRequestsPath(): string {
  return join(appDataDir(), 'command-run-requests.json');
}

function readAll(): Array<{ id: string; at: string }> {
  const path = commandRunRequestsPath();
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return Array.isArray(parsed) ? (parsed as Array<{ id: string; at: string }>) : [];
  } catch {
    return [];
  }
}

export function requestCommandRun(id: string): void {
  const rest = readAll().filter((row) => row.id !== id);
  writePrivateFile(commandRunRequestsPath(), JSON.stringify([...rest, { id, at: new Date().toISOString() }]));
}

/** The automations asked for, once each. */
export function takeCommandRunRequests(): string[] {
  const rows = readAll();
  if (!rows.length) return [];
  rmSync(commandRunRequestsPath(), { force: true });
  return rows.filter((row) => Date.now() - new Date(row.at).getTime() < FRESH_MS).map((row) => String(row.id));
}
