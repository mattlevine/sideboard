import { handoffParts, type HandbackPackage } from '../handoff-wire.js';
import { STILL_STARTING, STILL_WORKING, type HandbackAnswer, type HandbackCommand, type HandbackReply, type HandbackState } from '../handback-wire.js';
import type { CloudHost } from './cloud-host.js';
import { leadOf } from './host-lead-wiring.js';
import { hashName } from './host-mirror-store.js';
import { poolOf, reachWorkspace } from './host-takeover.js';

/**
 * The cloud host giving a workspace back to its Mac
 * (docs/system/self-hosted-cloud.md §25.3, F11). The package comes from the
 * cloud workspace and is passed on in parts; the lead moves back only when the
 * Mac says it applied it and the workspace says nothing there moved since.
 * Nothing is deleted here: the cloud copy stops taking work and stays.
 */

/**
 * `target`: the cloud workspace the package is from; null for an empty one. `born`: it was created in the cloud for the
 * Mac, so there is no lead to give back. In memory: after a restart the Mac asks again.
 */
type Held = { epoch: number; package: string; parts: (string | null)[]; target: string | null; born?: boolean };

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

/** The package from the cloud workspace, its first part held here with the rest still to fetch. */
async function build(host: CloudHost, id: string, from: { epoch: number; target: string; born?: boolean }, now: boolean): Promise<HandbackState> {
  const answer = await ask(host, from.target, 'build', { ...(now ? { stop: true } : {}), ...(from.born ? { born: true } : {}) });
  if (!answer) return { state: 'waiting', why: 'your cloud workspace did not start' };
  if (!answer.ok) return { state: 'waiting', why: answer.error.slice(0, 300) };
  if ('busy' in answer) return { state: 'waiting', why: STILL_WORKING };
  if (!('package' in answer)) return { state: 'waiting', why: 'your cloud workspace did not answer' };
  const parts = Array.from({ length: answer.parts }, (_, i) => (i === 0 ? answer.data : null));
  heldOf(host).set(id, { ...from, package: answer.package, parts });
  return { state: 'ready', package: answer.package, parts: answer.parts };
}

async function take(host: CloudHost, id: string, epoch: number, now: boolean): Promise<HandbackState> {
  // Created in the cloud while the Mac was away (§25.3): no lease, and it goes back once.
  const born = host.machines.byWorkspace(id);
  if (born?.forMac) {
    if (born.returned || born.kept || born.state === 'archived' || !born.machineId) return { state: 'gone' };
    return build(host, id, { epoch, target: id, born: true }, now);
  }
  const lead = leadOf(host);
  const record = lead.record(id);
  if (!record || record.leader !== 'cloud' || record.epoch !== epoch) return { state: 'gone' };
  if (lead.busy(id)) return { state: 'waiting', why: STILL_STARTING };
  // A takeover that failed is not tried again while the work is being taken back.
  lead.defer(id);
  const row = record.target ? host.machines.byWorkspace(record.target) : null;
  // The cloud never made a workspace for it, or it is gone: the Mac's own copy is all there is.
  if (!record.target || !row || row.state === 'archived' || !row.machineId) return empty(host, id, epoch, record.target ? 'your cloud workspace for it no longer exists' : undefined);
  return build(host, id, { epoch, target: record.target }, now);
}

async function part(host: CloudHost, id: string, name: string, index: number): Promise<string | null> {
  const got = heldOf(host).get(id);
  if (!got || got.package !== name || !Number.isSafeInteger(index) || index < 0 || index >= got.parts.length) return null;
  if (got.parts[index] !== null || !got.target) return got.parts[index] ?? null;
  const answer = await ask(host, got.target, 'part', { package: name, part: index });
  return answer?.ok && 'data' in answer ? answer.data : null;
}

/** Its work is on the Mac: the cloud copy stops taking work and stays, or takes sends where something is left to finish. */
function leave(host: CloudHost, target: string, keepCloud: boolean, from: { takenFrom?: string } = {}): void {
  host.machines.update(target, { ...from, ...(keepCloud ? { kept: host.now() } : { returned: host.now() }) });
  // Something stopped there that only it can finish stays the person's, and says so on every device.
  poolOf(host)?.workspaces.journalRow(target, keepCloud ? { kept: true } : { returned: true });
  if (!keepCloud) void poolOf(host)?.pool.stop(target, 'its work went back to your Mac').catch(() => false);
}

async function done(host: CloudHost, id: string, name: string, keepCloud: boolean, mirrorId: unknown): Promise<boolean> {
  const got = heldOf(host).get(id);
  if (!got || got.package !== name) return false;
  // A message is on its way there: the package may not have it.
  if (leadOf(host).busy(id)) return false;
  if (got.target) {
    const answer = await ask(host, got.target, 'done', { package: name });
    if (!answer?.ok || !('current' in answer) || !answer.current) {
      heldOf(host).delete(id);
      return false;
    }
  }
  heldOf(host).delete(id);
  if (got.born) {
    // The next takeover of the Mac's checkout uses this cloud workspace again, as after a takeover.
    const known = typeof mirrorId === 'string' && /^[0-9a-f]{32}$/.test(mirrorId);
    leave(host, got.target!, keepCloud, known ? { takenFrom: hashName(mirrorId) } : {});
    return true;
  }
  if (!leadOf(host).handBack(id, got.epoch)) return false;
  if (got.target) leave(host, got.target, keepCloud);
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
    const ok = await done(host, id, name, command.keepCloud === true, command.mirrorId).catch(() => false);
    return reply({ type: 'lead-handback-done', rid, ok });
  }
  host.reply(channel, { type: 'error', op: String((command as { type?: unknown }).type), message: 'bad lead message' });
}
