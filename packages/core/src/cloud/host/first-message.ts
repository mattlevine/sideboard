import { askedCreate, type AskedBy } from '../asked-by.js';
import { opFingerprint, RECEIPT_TTL_MS } from '../op-envelope.js';
import type { CloudUnsent } from '../workspace-rows.js';
import type { CloudHost } from './cloud-host.js';
import { mirrorState } from './host-mirror-ops.js';

/**
 * A new chat's first message, handed to the host with its create
 * (docs/system/self-hosted-cloud.md §25.7, C11), so a phone that is closed
 * before the create returns does not leave it unsent. The host keeps it,
 * sealed with the mirror, until the workspace takes it, the chat or workspace
 * is archived, or Lock. It goes as the very
 * operation the phone sends itself (same id, same payload, same device), so
 * the workspace takes it once, whichever arrives first.
 *
 * One not taken before its receipt would expire is never sent. It is kept as
 * a notice on the workspace's row, for the chat and Needs you on every device,
 * until the person sends it again or dismisses it. Its words stay in the
 * sealed file: the journal is told ids only, and devices get the words on the
 * host's rows (§26.1).
 */

const FILE = 'first-messages';
const MAX_TEXT = 200_000;

/** `lost`: too old to send; it stays only to be told. */
type First = { chatId: string; opId: string; text: string; title: string; askedBy: AskedBy; principal: string; at: number; lost?: true };
type Journal = (workspaceId: string, body: Record<string, unknown>) => void;

const expired = (host: CloudHost, held: First): boolean => host.now() - held.at >= RECEIPT_TTL_MS;
const notice = ({ chatId, opId, title, text, askedBy, at }: First): CloudUnsent => ({ chatId, opId, title, text, startedBy: askedBy, at });

const read = (host: CloudHost): Record<string, First> => mirrorState(host).mirror.files.json<Record<string, First>>(FILE) ?? {};
const write = (host: CloudHost, all: Record<string, First>): void => mirrorState(host).mirror.files.writeJson(FILE, all, true);
const sending = new WeakMap<CloudHost, Set<string>>();

/** Keep the create's first message, if it carries one, and send it. */
export function keepFirstMessage(host: CloudHost, payload: unknown, principal: string, workspaceId: unknown): void {
  const spec = (payload ?? {}) as { first?: Record<string, unknown>; askedBy?: unknown };
  const { chatId, opId, text, title } = spec.first ?? {};
  if (typeof workspaceId !== 'string' || typeof chatId !== 'string' || typeof opId !== 'string' || typeof text !== 'string' || typeof title !== 'string') return;
  if (!chatId || !opId || !text || chatId.length > 128 || opId.length > 128 || title.length > 200 || text.length > MAX_TEXT) return;
  write(host, { ...read(host), [workspaceId]: { chatId, opId, text, title, askedBy: askedCreate(spec, principal).askedBy, principal, at: host.now() } });
  void sendFirstMessage(host, workspaceId);
}

/** Send what a workspace still waits for. Asked again each time it says it is ready. */
export async function sendFirstMessage(host: CloudHost, workspaceId: string): Promise<void> {
  const hooks = host.workspaceHooks;
  if (!hooks || host.locked) return;
  const held = read(host)[workspaceId];
  // Not past the workspace's receipt: it could run twice. The sweep tells the person.
  if (!held || held.lost || expired(host, held)) return;
  // Not from a device since removed.
  if (!host.state.enrolled.includes(held.principal)) return forget(host, workspaceId);
  const busy = sending.get(host) ?? new Set<string>();
  sending.set(host, busy);
  if (busy.has(workspaceId)) return;
  busy.add(workspaceId);
  const { principal, opId, chatId, text, title, askedBy } = held;
  const target = `workspace:${workspaceId}`;
  const payload = { chatId, text, title, askedBy };
  const op = { opId, kind: 'send', target, principal, payload, fp: opFingerprint({ kind: 'send', target, principal, payload }), createdAt: held.at };
  try {
    // Anything but "taken" keeps it: a workspace not up yet is asked again when it is.
    if ((await hooks.forward(workspaceId, op, true)).state === 'applied') forget(host, workspaceId);
  } finally {
    busy.delete(workspaceId);
  }
}

function forget(host: CloudHost, workspaceId: string): void {
  const { [workspaceId]: _gone, ...rest } = read(host);
  write(host, rest);
}

/** Tell the person about each one that has become too old to send. Run on the host's timer. */
export function sweepFirstMessages(host: CloudHost, journal: Journal): void {
  if (host.locked) return;
  const all = read(host);
  for (const [workspaceId, held] of Object.entries(all)) {
    if (held.lost || !expired(host, held)) continue;
    write(host, { ...read(host), [workspaceId]: { ...held, lost: true } });
    host.audit('first-message-expired', { workspace: workspaceId });
    journal(workspaceId, { unsent: { chatId: held.chatId, opId: held.opId, startedBy: held.askedBy, at: held.at } });
  }
}

/** The notices there are, by workspace, for the host's rows. */
export function lostFirstMessages(host: CloudHost): Record<string, CloudUnsent> {
  if (host.locked) return {};
  return Object.fromEntries(Object.entries(read(host)).flatMap(([id, held]) => (held.lost ? [[id, notice(held)]] : [])));
}

/**
 * The chat got a message, it or its workspace was archived, or the person
 * dismissed the notice: nothing is kept or told any more. `chatId`: only if it is that chat's.
 */
export function dropFirstMessage(host: CloudHost, workspaceId: string, journal: Journal, chatId?: string): void {
  if (host.locked) return;
  const held = read(host)[workspaceId];
  if (!held || (chatId !== undefined && held.chatId !== chatId)) return;
  forget(host, workspaceId);
  if (held.lost) journal(workspaceId, { unsent: { chatId: held.chatId, gone: true } });
}
