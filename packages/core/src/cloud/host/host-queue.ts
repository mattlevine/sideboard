import type { AppMessage } from '../channel.js';
import { parseQueuedMessage, QUEUED_EXPIRES_MS, type QueuedItem, type QueuedState } from '../queued-wire.js';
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
/** A finished item stays this long, so the device that sent it can say what became of it. */
const KEPT_MS = 24 * 60 * 60 * 1000;

const open = (item: QueuedItem) => item.state === 'waiting' || item.state === 'held';

function read(host: CloudHost, files: MirrorFiles): QueuedItem[] {
  const now = host.now();
  return (files.json<QueuedItem[]>(FILE) ?? []).filter((item) => (open(item) ? now - item.changedAt < QUEUED_EXPIRES_MS : now - item.changedAt < KEPT_MS));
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
  files.writeJson(FILE, [...items, { message, sig, state: 'waiting', changedAt: at } satisfies QueuedItem], true);
  host.audit('mac-message-held', { id: opId, client: device });
  return null;
}

const STATES: QueuedState[] = ['held', 'delivered', 'refused'];

/**
 * `mirror-queue`: the owner Mac gets what waits for it; another device gets its
 * own messages and what became of them. `mirror-queue-set` (owner only) says so.
 */
export function handleQueueRead(host: CloudHost, files: MirrorFiles, channel: string, row: HostSessionRow, message: AppMessage): void {
  const rid = typeof message.rid === 'string' ? message.rid.slice(0, 64) : '';
  const owner = row.client === host.state.owner;
  const items = read(host, files);
  if (message.type === 'mirror-queue') {
    host.reply(channel, { type: 'mirror-queue-page', rid, items: items.filter((i) => (owner ? open(i) : i.message.device === row.client)) });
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
  if (state && found && open(found)) {
    const next: QueuedItem = { ...found, state, ...(reason ? { reason } : {}), changedAt: host.now() };
    files.writeJson(FILE, items.map((i) => (i === found ? next : i)), true);
  }
  host.reply(channel, { type: 'mirror-queue-ok', rid });
}
