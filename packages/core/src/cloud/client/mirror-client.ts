import type { AppMessage } from '../channel.js';
import { mirrorParts, type MirrorCommand, type MirrorListPage, type MirrorProject, type MirrorRow, type MirrorTranscript } from '../mirror-wire.js';

/**
 * A device's side of the mirror (docs/system/self-hosted-cloud.md §25.7, F12):
 * the owner Mac sends commands, every enrolled device reads. No Node APIs: the
 * phone imports it. `client` is an open, approved CloudClient.
 */

export type MirrorRequester = { request(message: Record<string, unknown>, replyTypes: string[], timeoutMs?: number): Promise<AppMessage> };

/** The host restarted and has not heard from one of the person's devices yet: try again later. */
export class MirrorHeld extends Error {}

/** The relay takes 16 MB of frames a socket in 10 s; a long upload stays at half. */
const WINDOW_MS = 10_000;
const WINDOW_CHARS = 6 * 1024 * 1024;
const sent = new WeakMap<MirrorRequester, { start: number; chars: number }>();

let counter = 0;
const nextId = () => `m${Date.now().toString(36)}-${(counter += 1)}`;

type SendOptions = {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Called right before each frame goes: it throws to send no more. */
  check?: () => void;
};

export function sendMirrorCommand(client: MirrorRequester, command: MirrorCommand, opts: SendOptions = {}): Promise<unknown> {
  return sendInParts(client, { type: 'mirror-part', ok: 'mirror-ok' }, mirrorParts(command), opts);
}

/**
 * One command in parts, each answered before the next goes. Every upload on a
 * client shares one budget, since the relay counts them together.
 */
export async function sendInParts(
  client: MirrorRequester,
  frame: { type: string; ok: string },
  parts: string[],
  opts: SendOptions = {},
): Promise<unknown> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const id = nextId();
  let result: unknown;
  for (const [part, body] of parts.entries()) {
    let window = sent.get(client);
    if (!window || now() - window.start >= WINDOW_MS) window = { start: now(), chars: 0 };
    else if (window.chars + body.length > WINDOW_CHARS) {
      await sleep(window.start + WINDOW_MS - now());
      window = { start: now(), chars: 0 };
    }
    window.chars += body.length;
    sent.set(client, window);
    opts.check?.();
    const reply = await client.request({ type: frame.type, id, part, last: part === parts.length - 1, text: body }, [frame.ok, 'held'], 30_000);
    if (reply.type === 'held') throw new MirrorHeld('your cloud host is waiting for one of your devices');
    // A late answer to an earlier command must not count for this one.
    if (reply.id !== id || reply.part !== part) throw new Error('an answer to another request');
    result = reply.result;
  }
  return result;
}

/** One read at a time per client: replies are matched by type, so two in flight could cross. */
const reads = new WeakMap<MirrorRequester, Promise<unknown>>();

export function readMirrorReply(client: MirrorRequester, message: Record<string, unknown>, replyType: string): Promise<AppMessage> {
  const rid = nextId();
  const run = async () => {
    const reply = await client.request({ ...message, rid }, [replyType, 'held'], 15_000);
    if (reply.type === 'held') throw new MirrorHeld('your cloud host is waiting for one of your devices');
    if (reply.rid !== rid) throw new Error('an answer to another request');
    return reply;
  };
  const next = (reads.get(client) ?? Promise.resolve()).then(run, run);
  reads.set(client, next.catch(() => undefined));
  return next;
}

/** Everything mirrored, every page of it. */
export async function readMirrorList(client: MirrorRequester): Promise<{ rows: MirrorRow[]; macOnline: boolean; now?: number; projects: MirrorProject[]; oldHost?: true; orchestration?: true }> {
  const rows: MirrorRow[] = [];
  let offset: number | null = 0;
  let macOnline = false;
  let now: number | undefined;
  let projects: MirrorProject[] = [];
  let listsProjects = false;
  let orchestration = false;
  while (offset !== null) {
    const reply = (await readMirrorReply(client, { type: 'mirror-list', offset }, 'mirror-list-page')) as unknown as MirrorListPage;
    rows.push(...(Array.isArray(reply.rows) ? reply.rows : []));
    macOnline = reply.macOnline === true;
    if (typeof reply.now === 'number') now = reply.now;
    if (Array.isArray(reply.projects)) {
      projects = reply.projects;
      listsProjects = true;
    }
    if (reply.orchestration === true) orchestration = true;
    offset = typeof reply.next === 'number' && reply.next > offset ? reply.next : null;
  }
  // A host from before C11 names no projects at all: its phone says to update it.
  return { rows, macOnline, projects, ...(listsProjects ? {} : { oldHost: true as const }), ...(orchestration ? { orchestration: true as const } : {}), ...(now === undefined ? {} : { now }) };
}

/** One page of a chat from the host's copy (no machine is woken); null when it is not mirrored any more. */
export async function readMirrorPage(client: MirrorRequester, chatId: string, before?: number): Promise<MirrorTranscript | null> {
  const reply = await readMirrorReply(client, { type: 'mirror-page', chatId, ...(before !== undefined ? { before } : {}) }, 'mirror-chat-page');
  return (reply.page as MirrorTranscript | null) ?? null;
}
