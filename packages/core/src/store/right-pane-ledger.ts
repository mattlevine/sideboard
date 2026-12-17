import { readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';

/**
 * Per-chat side column state the desktop keeps across restarts: open tabs,
 * when each was touched, and which version of a pane the person closed. The
 * renderer owns the shape (`right-pane-ledger.ts` there); this file stores one
 * JSON value per chat in the app data dir, beside the chats it describes.
 */
type LedgerMap = Record<string, unknown>;

/** Oldest chats (by their `at`) drop past this many. */
const MAX_CHATS = 400;

function ledgerPath(): string {
  return join(appDataDir(), 'right-pane-ledger.json');
}

export function readRightPaneLedgers(): LedgerMap {
  try {
    const parsed = JSON.parse(readFileSync(ledgerPath(), 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as LedgerMap) : {};
  } catch {
    return {};
  }
}

function writtenAt(value: unknown): number {
  const at = (value as { at?: unknown } | null)?.at;
  return typeof at === 'number' ? at : 0;
}

/** Store one chat's ledger; `null` forgets it. */
export function writeRightPaneLedger(threadId: string, ledger: unknown): void {
  const id = threadId.trim();
  if (!id) return;
  const map = readRightPaneLedgers();
  if (ledger == null) delete map[id];
  else map[id] = ledger;
  const ids = Object.keys(map);
  if (ids.length > MAX_CHATS) {
    ids
      .sort((a, b) => writtenAt(map[a]) - writtenAt(map[b]))
      .slice(0, ids.length - MAX_CHATS)
      .forEach((old) => delete map[old]);
  }
  const path = ledgerPath();
  const tmp = `${path}.${process.pid}.tmp`;
  writePrivateFile(tmp, JSON.stringify(map));
  renameSync(tmp, path);
}
