import { handoffParts, type HandbackPackage } from '../handoff-wire.js';
import type { HandbackAnswer, HandbackCommand, HandbackReply, HandbackState } from '../handback-wire.js';
import type { CloudHost } from './cloud-host.js';
import { leadOf } from './host-lead-wiring.js';
import { poolOf, reachWorkspace } from './host-takeover.js';

/**
 * The cloud host giving a workspace back to its Mac
 * (docs/system/self-hosted-cloud.md §25.3, F11). The package comes from the
 * cloud workspace and is passed on in parts; the lead moves back only when the
 * Mac says it applied it and the workspace says nothing there moved since.
 * Nothing is deleted here: the cloud copy stops taking work and stays.
 */

/** `target`: the cloud workspace the package is from; null for an empty one. In memory: after a restart the Mac asks again. */
type Held = { epoch: number; package: string; parts: (string | null)[]; target: string | null };

const held = new WeakMap<CloudHost, Map<string, Held>>();
/** Reading a large checkout and its sessions takes a while. */
const BUILD_TIMEOUT_MS = 10 * 60_000;

const heldOf = (host: CloudHost) => {
  const map = held.get(host) ?? new Map<string, Held>();
  held.set(host, map);
  return map;
};

async function ask(host: CloudHost, target: string, step: 'build' | 'part' | 'done', more: Record<string, unknown>): Promise<HandbackAnswer | null> {
  const attached = poolOf(host);
  if (!attached) return null;
  const reached = await reachWorkspace(attached, target);
  if (!reached) return null;
  const reply = await attached.workspaces.ask(reached.machineId, (id) => reached.conn.send({ type: 'handback', id, step, ...more }), BUILD_TIMEOUT_MS);
  return (reply.body as HandbackAnswer | undefined) ?? null;
}

/** Nothing to bring back: the Mac only takes the lead again, told why if something is missing. */
function empty(host: CloudHost, id: string, epoch: number, lost?: string): HandbackState {
  const pkg: HandbackPackage = { v: 1, files: null, chats: [], from: null, ...(lost ? { lost } : {}) };
  const parts = handoffParts(pkg);
  const name = `none-${epoch}-${lost ? 1 : 0}`;
  heldOf(host).set(id, { epoch, package: name, parts, target: null });
  return { state: 'ready', package: name, parts: parts.length };
}

async function take(host: CloudHost, id: string, epoch: number, now: boolean): Promise<HandbackState> {
  const lead = leadOf(host);
  const record = lead.record(id);
  if (!record || record.leader !== 'cloud' || record.epoch !== epoch) return { state: 'gone' };
  if (lead.busy(id)) return { state: 'waiting', why: 'your cloud is still starting on it' };
  // A takeover that failed is not tried again while the work is being taken back.
  lead.defer(id);
  const row = record.target ? host.machines.byWorkspace(record.target) : null;
  // The cloud never made a workspace for it, or it is gone: the Mac's own copy is all there is.
  if (!record.target || !row || row.state === 'archived' || !row.machineId) return empty(host, id, epoch, record.target ? 'your cloud workspace for it no longer exists' : undefined);
  const answer = await ask(host, record.target, 'build', now ? { stop: true } : {});
  if (!answer) return { state: 'waiting', why: 'your cloud workspace did not start' };
  if (!answer.ok) return { state: 'waiting', why: answer.error.slice(0, 300) };
  if ('busy' in answer) return { state: 'waiting', why: 'agents are still working there' };
  if (!('package' in answer)) return { state: 'waiting', why: 'your cloud workspace did not answer' };
  const parts = Array.from({ length: answer.parts }, (_, i) => (i === 0 ? answer.data : null));
  heldOf(host).set(id, { epoch, package: answer.package, parts, target: record.target });
  return { state: 'ready', package: answer.package, parts: answer.parts };
}

async function part(host: CloudHost, id: string, name: string, index: number): Promise<string | null> {
  const got = heldOf(host).get(id);
  if (!got || got.package !== name || !Number.isSafeInteger(index) || index < 0 || index >= got.parts.length) return null;
  if (got.parts[index] !== null || !got.target) return got.parts[index] ?? null;
  const answer = await ask(host, got.target, 'part', { package: name, part: index });
  return answer?.ok && 'data' in answer ? answer.data : null;
}

async function done(host: CloudHost, id: string, name: string, keepCloud: boolean): Promise<boolean> {
  const got = heldOf(host).get(id);
  if (!got || got.package !== name) return false;
  const lead = leadOf(host);
  if (got.target) {
    const answer = await ask(host, got.target, 'done', { package: name });
    if (!answer?.ok || !('current' in answer) || !answer.current) {
      heldOf(host).delete(id);
      return false;
    }
  }
  heldOf(host).delete(id);
  if (!lead.handBack(id, got.epoch)) return false;
  if (got.target && !keepCloud) {
    host.machines.update(got.target, { returned: host.now() });
    void poolOf(host)?.pool.stop(got.target, 'its work went back to your Mac').catch(() => false);
  } else if (got.target) {
    // Something stopped there that only it can finish: it stays the person's, and says so on every device.
    host.machines.update(got.target, { kept: host.now() });
    poolOf(host)?.workspaces.journalRow(got.target, { kept: true });
  }
  return true;
}

export async function handleHandback(host: CloudHost, channel: string, command: HandbackCommand): Promise<void> {
  const rid = String(command.rid ?? '').slice(0, 128);
  const id = String(command.workspaceId ?? '').slice(0, 64);
  const reply = (message: HandbackReply) => host.reply(channel, message);
  if (command.type === 'lead-take') {
    const state = await take(host, id, Number(command.epoch), command.now === true).catch((err: unknown): HandbackState => ({ state: 'waiting', why: (err instanceof Error ? err.message : String(err)).slice(0, 300) }));
    return reply({ type: 'lead-handback', rid, ...state });
  }
  const name = String(command.package ?? '').slice(0, 64);
  if (command.type === 'lead-part') {
    const data = await part(host, id, name, Number(command.part)).catch(() => null);
    return reply({ type: 'lead-handback-part', rid, data });
  }
  if (command.type === 'lead-done') {
    const ok = await done(host, id, name, command.keepCloud === true).catch(() => false);
    return reply({ type: 'lead-handback-done', rid, ok });
  }
  host.reply(channel, { type: 'error', op: String((command as { type?: unknown }).type), message: 'bad lead message' });
}
