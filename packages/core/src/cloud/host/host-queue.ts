import type { AppMessage } from '../channel.js';
import { parseQueuedMessage, QUEUED_EXPIRES_MS, QUEUED_KEPT_MS, QUEUED_NOT_TAKEN, type QueuedItem, type QueuedState } from '../queued-wire.js';
import type { CloudHost, HostSessionRow } from './cloud-host.js';
import { mirrorState } from './host-mirror-ops.js';
import type { MirrorFiles } from './host-mirror-store.js';

/**
 * Messages left for the owner Mac (docs/system/self-hosted-cloud.md §25.3,
 * C10), kept with the mirror: encrypted, outside the journal, and deleted by
 * Lock with it. The host only holds them. It does not judge the signature: the
 * Mac does, since a host cannot be what protects against itself.
 */

const FILE = 'queue';
const MAX_WAITING = 100;
/** Open and finished together: the oldest finished go first. */
const MAX_KEPT = 300;
const DAY_MS = 24 * 60 * 60 * 1000;
/** One the Mac holds for the person waits for them there, much longer than one it never took. */
const HELD_KEPT_MS = 90 * DAY_MS;

const open = (item: QueuedItem) => item.state === 'waiting' || item.state === 'held';

/**
 * As things stand now. One the Mac did not take within 7 days is not deleted:
 * it becomes `dropped`, which both the Mac and the device that sent it are told.
 * A read that finds expired ones deletes them from the file.
 */
function read(host: CloudHost, files: MirrorFiles): QueuedItem[] {
  const now = host.now();
  const stored = files.json<QueuedItem[]>(FILE) ?? [];
  const items = stored
    .map((item): QueuedItem =>
      item.state === 'waiting' && now - item.changedAt >= QUEUED_EXPIRES_MS ? { ...item, state: 'dropped', reason: QUEUED_NOT_TAKEN, changedAt: item.changedAt + QUEUED_EXPIRES_MS } : item,
    )
    .filter((item) => now - item.changedAt < (item.state === 'held' ? HELD_KEPT_MS : item.state === 'waiting' ? QUEUED_EXPIRES_MS : QUEUED_KEPT_MS));
  if (items.length < stored.length) files.writeJson(FILE, items, true);
  return items;
}

/** Keep one device's signed message. Returns why not, or null when held (again, for a retry). */
export function holdForMac(host: CloudHost, device: string, opId: string, payload: unknown, at: number): string | null {
  const { message: body, sig } = (payload ?? {}) as { message?: unknown; sig?: unknown };
  const message = parseQueuedMessage(body);
  if (!message || typeof sig !== 'string' || sig.length > 200 || message.id !== opId) return 'not a message for your Mac';
  if (message.device !== device) return 'a message is sent by the device that signed it';
  const files = mirrorState(host).mirror.files;
  const items = read(host, files);
  if (items.some((i) => i.message.id === opId)) return null;
  if (items.filter(open).length >= MAX_WAITING) return 'too many messages are waiting for your Mac';
  const extra = items.length + 1 - MAX_KEPT;
  const oldest = extra > 0 ? new Set(items.filter((i) => !open(i)).slice(0, extra)) : null;
  files.writeJson(FILE, [...items.filter((i) => !oldest?.has(i)), { message, sig, state: 'waiting', changedAt: at } satisfies QueuedItem], true);
  host.audit('mac-message-held', { id: opId, client: device });
  return null;
}

const STATES: QueuedState[] = ['held', 'delivered', 'refused'];

/**
 * `mirror-queue`: the owner Mac gets what waits for it, and what was dropped
 * before it looked; another device gets its own messages and what became of them. `mirror-queue-set` (owner only) says so.
 */
export function handleQueueRead(host: CloudHost, files: MirrorFiles, channel: string, row: HostSessionRow, message: AppMessage): void {
  const rid = typeof message.rid === 'string' ? message.rid.slice(0, 64) : '';
  const owner = row.client === host.state.owner;
  const items = read(host, files);
  if (message.type === 'mirror-queue') {
    host.reply(channel, { type: 'mirror-queue-page', rid, items: items.filter((i) => (owner ? open(i) || i.state === 'dropped' : i.message.device === row.client)) });
    return;
  }
  if (!owner) {
    host.audit('op-refused', { op: message.type, client: row.client, reason: 'only the owner Mac says what became of a message' });
    host.reply(channel, { type: 'error', op: message.type, message: 'only the owner Mac says what became of a message' });
    return;
  }
  const state = STATES.find((s) => s === message.state);
  const reason = typeof message.reason === 'string' ? message.reason.slice(0, 200) : undefined;
  const found = items.find((i) => i.message.id === message.id);
  // The Mac knows better than the clock that dropped one: it may have run it and not managed to say so.
  if (state && found && (open(found) || found.state === 'dropped')) {
    const { reason: _old, ...bare } = found;
    const next: QueuedItem = { ...bare, state, ...(reason ? { reason } : {}), changedAt: host.now() };
    files.writeJson(FILE, items.map((i) => (i === found ? next : i)), true);
  }
  host.reply(channel, { type: 'mirror-queue-ok', rid });
}
