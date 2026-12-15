import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { appSettingsPath } from './app-settings.js';

/**
 * A `localRevision` per Settings → Environment key (docs/system/self-hosted-cloud.md
 * §18.3, T12k): a random 128-bit id drawn at every local save of that key and
 * kept beside the settings. The cloud outbox refers to a secret by key and
 * revision, never by value or a hash of one; a reference resolves only while
 * the revision is unchanged. A new revision is written before the value, so a
 * crash between the two makes a queued push "approve again", never a newer value.
 */

function path(): string {
  return join(dirname(appSettingsPath()), 'env-revisions.json');
}

function read(): Record<string, string> {
  try {
    return existsSync(path()) ? (JSON.parse(readFileSync(path(), 'utf8')) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function envRevision(key: string): string | null {
  return read()[key] ?? null;
}

/** New revisions for keys about to be saved or deleted. */
export function stampEnvRevisions(keys: string[]): void {
  if (keys.length === 0) return;
  const revisions = read();
  for (const key of keys) revisions[key.trim()] = randomBytes(16).toString('base64url');
  const tmp = `${path()}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(revisions)}\n`, { mode: 0o600 });
  renameSync(tmp, path());
}
