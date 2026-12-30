/**
 * The person's choices about each Settings → Connectors CLI token (Vercel,
 * Supabase) and their cloud (docs/system/self-hosted-cloud.md §28): This Mac
 * only, and removed from the cloud by the person. Their own file, for the
 * reason `mcp-cloud-choices.json` is one: an older build rewrites settings and
 * drops fields it does not know, and this one would then share a connection the
 * person kept back.
 */
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';

export type ConnectorCloudChoices = {
  /** Service ids (`vercel`, `supabase`) marked This Mac only. */
  macOnly: string[];
  /** Service ids the person removed from their cloud. Only Share, or switching This Mac only off, clears one. */
  removed: string[];
  /** Signed removals already counted, so one cleared by Share stays cleared. */
  seenRevokes: string[];
};

export const connectorCloudChoicesPath = (): string => join(appDataDir(), 'connector-cloud-choices.json');

const strings = (value: unknown): value is string[] => value === undefined || (Array.isArray(value) && value.every((v) => typeof v === 'string'));

/** Null: the file is there and cannot be read. Nothing may be shared then. */
export function readConnectorCloudChoices(): ConnectorCloudChoices | null {
  const path = connectorCloudChoicesPath();
  if (!existsSync(path)) return { macOnly: [], removed: [], seenRevokes: [] };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<ConnectorCloudChoices> | null;
    // A list of the wrong shape is not an empty one: it may be hiding a This Mac only.
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !strings(raw.macOnly) || !strings(raw.removed) || !strings(raw.seenRevokes)) return null;
    return { macOnly: raw.macOnly ?? [], removed: raw.removed ?? [], seenRevokes: raw.seenRevokes ?? [] };
  } catch {
    return null;
  }
}

export function updateConnectorCloudChoices(next: (choices: ConnectorCloudChoices) => ConnectorCloudChoices): void {
  const choices = readConnectorCloudChoices();
  const path = connectorCloudChoicesPath();
  // Writing over a file that cannot be read would drop every other choice in it.
  if (!choices) throw new Error(`Sideboard cannot read ${path}.`);
  writePrivateFile(`${path}.tmp`, `${JSON.stringify(next(choices), null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}
