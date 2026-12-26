import { askedCreate, type AskedBy } from '../asked-by.js';
import { opFingerprint, RECEIPT_TTL_MS } from '../op-envelope.js';
import type { CloudHost } from './cloud-host.js';
import { mirrorState } from './host-mirror-ops.js';

/**
 * A new chat's first message, handed to the host with its create
 * (docs/system/self-hosted-cloud.md §25.7, C11), so a phone that is closed
 * before the create returns does not leave it unsent. The host keeps it,
 * sealed with the mirror, until the workspace takes it. It goes as the very
 * operation the phone sends itself (same id, same payload, same device), so
 * the workspace takes it once, whichever arrives first.
 */

const FILE = 'first-messages';
const MAX_TEXT = 200_000;

type First = { chatId: string; opId: string; text: string; title: string; askedBy: AskedBy; principal: string; at: number };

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
  if (!held) return;
  const forget = () => {
    const { [workspaceId]: _sent, ...rest } = read(host);
    write(host, rest);
  };
  // Not from a device since removed, and not past the workspace's receipt: it could run twice.
  if (!host.state.enrolled.includes(held.principal) || host.now() - held.at >= RECEIPT_TTL_MS) return forget();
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
    if ((await hooks.forward(workspaceId, op, true)).state === 'applied') forget();
  } finally {
    busy.delete(workspaceId);
  }
}
