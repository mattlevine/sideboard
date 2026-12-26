/**
 * The person's choices about each registered MCP server and their cloud
 * (docs/system/self-hosted-cloud.md §23.1): This Mac only, and removed from the
 * cloud by the person. Their own file, not `mcp-servers.json`: an older build
 * rewrites that list and drops fields it does not know, and this one would
 * then share a server the person kept back.
 */
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';

export type McpCloudChoices = {
  /** Server ids marked This Mac only. */
  macOnly: string[];
  /** Server ids the person removed from their cloud. Only Share, or switching This Mac only off, clears one. */
  removed: string[];
  /** Signed removals already counted, so one cleared by Share stays cleared. */
  seenRevokes: string[];
};

export const mcpCloudChoicesPath = (): string => join(appDataDir(), 'mcp-cloud-choices.json');

const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

/** Null: the file is there and cannot be read. Nothing may be shared then. */
export function readMcpCloudChoices(): McpCloudChoices | null {
  const path = mcpCloudChoicesPath();
  if (!existsSync(path)) return { macOnly: [], removed: [], seenRevokes: [] };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<McpCloudChoices>;
    return { macOnly: ids(raw.macOnly), removed: ids(raw.removed), seenRevokes: ids(raw.seenRevokes) };
  } catch {
    return null;
  }
}

export function updateMcpCloudChoices(next: (choices: McpCloudChoices) => McpCloudChoices): void {
  const choices = readMcpCloudChoices();
  // Writing over a file that cannot be read would drop every other choice in it.
  if (!choices) throw new Error(`Sideboard cannot read ${mcpCloudChoicesPath()}.`);
  const path = mcpCloudChoicesPath();
  writePrivateFile(`${path}.tmp`, `${JSON.stringify(next(choices), null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

/** `ids` added to or taken out of a list. */
export const toggled = (list: string[], some: string[], on: boolean): string[] =>
  on ? [...new Set([...list, ...some])] : list.filter((id) => !some.includes(id));

export function mcpRemovedFromCloud(serverId: string): boolean {
  return readMcpCloudChoices()?.removed.includes(serverId) ?? true;
}

export function setMcpRemovedFromCloud(serverId: string, removed: boolean): void {
  updateMcpCloudChoices((c) => ({ ...c, removed: toggled(c.removed, [serverId], removed) }));
}
