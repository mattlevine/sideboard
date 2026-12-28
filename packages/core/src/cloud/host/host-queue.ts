import type { AppMessage } from '../channel.js';
import { parseQueuedMessage, QUEUED_EXPIRES_MS, QUEUED_KEPT_MS, QUEUED_NOT_TAKEN, type QueuedItem, type QueuedState } from '../queued-wire.js';
import type { CloudHost, HostSessionRow } from './cloud-host.js';
import { mirrorState } from './host-mirror-ops.js';
import type { MirrorFiles } from './host-mirror-store.js';

/**
 * Messages left for the owner Mac (docs/system/self-hosted-cloud.md §25.3,
 * C10), kept with the mirror: encrypted, outside the journal, and deleted by
 * Lock with it. While the Mac runs them the host only holds them, and the Mac
 * judges the signature. One the cloud runs instead, the host judges itself
 * (host-asked.ts). Each goes to one side only: `seen` once the Mac was given
 * it, `by: 'cloud'` once the cloud took it.
 */

const FILE = 'queue';
const MAX_WAITING = 100;
/** Open and finished together: the oldest finished go first. */
const MAX_KEPT = 300;
const DAY_MS = 24 * 60 * 60 * 1000;
/** One the Mac holds for the person waits for them there, much longer than one it never took. */
const HELD_KEPT_MS = 90 * DAY_MS;

export const open = (item: QueuedItem) => item.state === 'waiting' || item.state === 'held';

/** What only the host keeps of one it took: the workspace it is for, whether a send left, and what goes with it. */
export type HostQueued = QueuedItem & { ws?: string; tried?: true; note?: string; cloudNo?: string };

/** The question a message answers, or "undefined" for one that answers none. */
export const askingOf = ({ message }: QueuedItem) => `${message.chatId} ${message.ask}`;

/**
 * A question takes one answer. Once one was delivered, another that neither
 * side has yet is refused: the Mac's copy of the chat may still show the
 * question, and it would run a second one.
 */
function oneAnswer(items: HostQueued[], now: number): HostQueued[] {
  const done = new Set(items.filter((i) => i.message.ask && i.state === 'delivered').map(askingOf));
  return items.map((i): HostQueued => (i.message.ask && i.state === 'waiting' && !i.seen && !i.by && done.has(askingOf(i)) ? { ...i, state: 'refused', reason: 'that question already has an answer', changedAt: now } : i));
}

/**
 * As things stand now. One the Mac did not take within 7 days is not deleted:
 * it becomes `dropped`, which both the Mac and the device that sent it are told.
 * A read that finds expired ones deletes them from the file.
 */
function read(host: CloudHost, files: MirrorFiles): HostQueued[] {
  const now = host.now();
  const stored = files.json<HostQueued[]>(FILE) ?? [];
  const items = stored
    .map((item): HostQueued =>
      item.state === 'waiting' && now - item.changedAt >= QUEUED_EXPIRES_MS ? { ...item, state: 'dropped', reason: QUEUED_NOT_TAKEN, changedAt: item.changedAt + QUEUED_EXPIRES_MS } : item,
    )
    .filter((item) => now - item.changedAt < (item.state === 'held' ? HELD_KEPT_MS : item.state === 'waiting' ? QUEUED_EXPIRES_MS : QUEUED_KEPT_MS));
  const settled = oneAnswer(items, now);
  if (items.length < stored.length || settled.some((item, n) => item !== items[n])) files.writeJson(FILE, settled, true);
  return settled;
}

export const queued = (host: CloudHost): HostQueued[] => read(host, mirrorState(host).mirror.files);
export const saveQueued = (host: CloudHost, items: HostQueued[]): void => mirrorState(host).mirror.files.writeJson(FILE, items, true);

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

/** What a device is told beside its own waiting message (host-asked.ts). */
export type Explain = (host: CloudHost, item: HostQueued) => Pick<QueuedItem, 'why' | 'soon'>;

/** The host's own notes stay here. */
const told = ({ ws: _ws, tried: _tried, note: _note, cloudNo: _no, ...item }: HostQueued): QueuedItem => item;

/**
 * `mirror-queue`: the owner Mac gets what waits for it, and what was dropped
 * before it looked; another device gets its own messages and what became of them. `mirror-queue-set` (owner only) says so.
 */
export function handleQueueRead(host: CloudHost, files: MirrorFiles, channel: string, row: HostSessionRow, message: AppMessage, explain: Explain): void {
  const rid = typeof message.rid === 'string' ? message.rid.slice(0, 64) : '';
  const owner = row.client === host.state.owner;
  const items = read(host, files);
  if (message.type === 'mirror-queue') {
    if (!owner) {
      const mine = items.filter((i) => i.message.device === row.client).map((i) => ({ ...told(i), ...explain(host, i) }));
      return void host.reply(channel, { type: 'mirror-queue-page', rid, items: mine });
    }
    // Nor another answer to a question the cloud has one in hand for: both would run.
    const inHand = new Set(items.filter((i) => i.by === 'cloud' && open(i) && i.message.ask).map(askingOf));
    const given = items.filter((i) => i.by !== 'cloud' && !(i.message.ask && inHand.has(askingOf(i))) && (open(i) || i.state === 'dropped'));
    // On disk before the Mac has it: from here the cloud never runs these.
    if (given.some((i) => !i.seen)) {
      const ids = new Set(given.map((i) => i.message.id));
      files.writeJson(FILE, items.map((i) => (ids.has(i.message.id) ? { ...i, seen: true } : i)), true);
    }
    host.reply(channel, { type: 'mirror-queue-page', rid, items: given.map(told) });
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
  if (state && found && found.by !== 'cloud' && (open(found) || found.state === 'dropped')) {
    const { reason: _old, ...bare } = found;
    const next: HostQueued = { ...bare, state, ...(reason ? { reason } : {}), changedAt: host.now() };
    files.writeJson(FILE, items.map((i) => (i === found ? next : i)), true);
  }
  host.reply(channel, { type: 'mirror-queue-ok', rid });
}
