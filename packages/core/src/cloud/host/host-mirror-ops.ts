import { join } from 'node:path';
import type { AppMessage } from '../channel.js';
import { MIRROR_COMMAND_CHARS, type MirrorCommand } from '../mirror-wire.js';
import type { CloudHost, HostSessionRow } from './cloud-host.js';
import { leadOf } from './host-lead-wiring.js';
import { HostMirror, MirrorRefusal } from './host-mirror.js';
import { MirrorFiles } from './host-mirror-store.js';
import { explainQueued } from './host-asked.js';
import { handleQueueRead } from './host-queue.js';

/**
 * The mirror's messages on the cloud host (docs/system/self-hosted-cloud.md
 * §25.7, F12). Only the owner Mac writes; any enrolled device reads.
 * Assistants and cloud workspace agents have no way to these: they never open
 * an end-to-end session.
 */

/** The Mac polls every few seconds; quiet for longer than this, it is not online. */
export const MAC_ONLINE_MS = 30_000;

type Pending = { id: string; parts: string[]; size: number };
type State = { mirror: HostMirror; heard: number; pending: WeakMap<HostSessionRow, Pending>; writing: Promise<unknown> };

const states = new WeakMap<CloudHost, State>();

export function mirrorState(host: CloudHost): State {
  let state = states.get(host);
  if (!state) {
    // A write queued before Lock must not put the copy, or a new key, back.
    const files = new MirrorFiles(join(host.store.dir, 'mirror'), () => host.store.mirrorKey(), () => host.store.stopped || host.locked);
    const mirror = new HostMirror(files, (event, data) => host.audit(event, data), () => host.now());
    state = { mirror, heard: 0, pending: new WeakMap(), writing: Promise.resolve() };
    states.set(host, state);
  }
  return state;
}

/** Every message of an owner Mac session says it is there. */
export function noteOwnerHeard(host: CloudHost, row: HostSessionRow): void {
  if (row.client && row.client === host.state.owner) mirrorState(host).heard = host.now();
}

export function macOnline(host: CloudHost, state: State = mirrorState(host)): boolean {
  const connected = [...host.sessions.values()].some((s) => s.client === host.state.owner && !s.session.closed);
  return connected && host.now() - state.heard < MAC_ONLINE_MS;
}

export const ownerMacOnline = (host: CloudHost): boolean => macOnline(host, mirrorState(host));

/** An error's kind, never its message: a parse error quotes what it was reading. */
const kindOf = (err: unknown) => (err instanceof Error ? ((err as NodeJS.ErrnoException).code ?? err.name) : 'error');

export function handleMirrorOp(host: CloudHost, channel: string, row: HostSessionRow, message: AppMessage): void {
  const state = mirrorState(host);
  const rid = typeof message.rid === 'string' ? message.rid.slice(0, 64) : '';
  if (message.type === 'mirror-queue' || message.type === 'mirror-queue-set') return handleQueueRead(host, state.mirror.files, channel, row, message, explainQueued);
  if (message.type === 'mirror-list' || message.type === 'mirror-page') {
    try {
      if (message.type === 'mirror-list') {
        const page = state.mirror.list(Number(message.offset ?? 0), macOnline(host, state));
        const rows = page.rows.map((w) => {
          const why = leadOf(host).whyOf(w.id);
          const leader = leadOf(host).leaderOf(w.id);
          const target = leader === 'cloud' ? leadOf(host).record(w.id)?.target : undefined;
          return { ...w, leader, ...(why ? { why, ...(leadOf(host).queued(w.id) ? { queued: true as const } : {}) } : {}), ...(target ? { target } : {}) };
        });
        // §26.6, on the first page only: a host deployed without workspaces refuses every create.
        const orchestration = page.projects && host.workspaceHooks ? { orchestration: true as const } : {};
        host.reply(channel, { type: 'mirror-list-page', rid, ...page, ...orchestration, rows, now: host.now() });
      } else {
        const before = typeof message.before === 'number' ? message.before : undefined;
        host.reply(channel, { type: 'mirror-chat-page', rid, page: state.mirror.page(String(message.chatId ?? ''), before) });
      }
    } catch (err) {
      host.say(`mirror read failed: ${kindOf(err)}`);
      host.reply(channel, { type: 'error', op: message.type, message: 'the mirror read failed' });
    }
    return;
  }
  const id = typeof message.id === 'string' ? message.id.slice(0, 64) : '';
  const fail = (reason: string) => {
    state.pending.delete(row);
    host.reply(channel, { type: 'error', op: message.type, message: reason });
  };
  if (row.client !== host.state.owner) {
    host.audit('op-refused', { op: message.type, client: row.client, reason: 'only the owner Mac writes the mirror' });
    return fail('only the owner Mac writes the mirror');
  }
  const part = Number(message.part);
  const pending = part === 0 ? { id, parts: [], size: 0 } : state.pending.get(row);
  if (!pending || pending.id !== id || pending.parts.length !== part || typeof message.text !== 'string') return fail('a part is missing');
  pending.parts.push(message.text);
  pending.size += message.text.length;
  if (pending.size > MIRROR_COMMAND_CHARS) return fail('too large to mirror');
  if (message.last !== true) {
    state.pending.set(row, pending);
    host.reply(channel, { type: 'mirror-ok', id, part });
    return;
  }
  state.pending.delete(row);
  // One write at a time: the list and a chat's files must not change under each other.
  state.writing = state.writing.then(async () => {
    try {
      const result = await state.mirror.apply(JSON.parse(pending.parts.join('')) as MirrorCommand);
      host.reply(channel, { type: 'mirror-ok', id, part, result });
    } catch (err) {
      if (err instanceof MirrorRefusal) return fail(err.message);
      host.say(`mirror write failed: ${kindOf(err)}`);
      fail('the mirror write failed');
    }
  });
}
