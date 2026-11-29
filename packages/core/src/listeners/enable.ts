import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { appDataDir } from '../store/paths.js';
import { writePrivateFile } from '../store/private-file.js';
import { listenerKey } from './discover.js';

export type ListenerEnableMap = Record<string, boolean>;

export function listenerEnablePath(): string {
  return join(appDataDir(), 'listener-enable.json');
}

export function loadListenerEnableMap(): ListenerEnableMap {
  try {
    const path = listenerEnablePath();
    if (!existsSync(path)) return {};
    const raw = JSON.parse(readFileSync(path, 'utf8')) as ListenerEnableMap;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: ListenerEnableMap = {};
    for (const [key, value] of Object.entries(raw)) {
      if (typeof key === 'string' && key.includes('#') && value === true) out[key] = true;
    }
    return out;
  } catch {
    return {};
  }
}

function saveListenerEnableMap(map: ListenerEnableMap): void {
  writePrivateFile(listenerEnablePath(), `${JSON.stringify(map, null, 2)}\n`);
}

/** True when a person has enabled this listener in Settings. Default off. */
export function isRepoListenerEnabled(repoPath: string, id: string): boolean {
  return loadListenerEnableMap()[listenerKey(repoPath, id)] === true;
}

/**
 * Person-only enable/disable (Settings IPC). Agents have no MCP tool for this —
 * same bar as the Advanced GitHub-wake switch.
 */
export function setRepoListenerEnabled(repoPath: string, id: string, enabled: boolean): boolean {
  const path = repoPath.trim();
  const listenerId = id.trim();
  if (!path) throw new Error('Pass a workspace path.');
  if (!listenerId) throw new Error('Pass a listener id.');
  const key = listenerKey(path, listenerId);
  const map = loadListenerEnableMap();
  if (enabled) map[key] = true;
  else delete map[key];
  saveListenerEnableMap(map);
  return enabled === true;
}
