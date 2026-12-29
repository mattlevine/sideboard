/**
 * The cloud host's copy of each approved responder
 * (docs/system/cloud-automations-responder-setup.md). The config and its
 * signature sit in the responder's sealed log, the keys in its sealed key file:
 * neither is a vault item or part of an automation's copy, so nothing a run's
 * machine is built from can hold them. Only the owner Mac writes.
 *
 * `responder-floor.json` holds how new the newest approval was, per automation.
 * It outlives a turn-off and Lock, so an older one never comes back.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AUTOMATION_ID } from '../automation/grant.js';
import type { ResponderHostConfig } from '../automation/responder-config.js';
import {
  keyValueProblem,
  MODEL_KEY,
  secretsProblem,
  verifyResponder,
  type HostResponderRow,
  type ResponderCommand,
  type ResponderSetup,
} from '../automation/responder-setup.js';
import { STALE_APPROVAL } from '../automation/upload-wire.js';
import { writeAtomic } from './audit-files.js';
import type { CloudHost } from './cloud-host.js';
import { AutomationRefusal, automationStore } from './host-automation-store.js';
import { hashName } from './host-mirror-store.js';
import { responderOn } from './host-responder.js';
import { endResponder, responderEntries, responderKeys, responderSetups, saveResponderSetup, setResponderKeys, type ResponderKeys } from './host-responder-store.js';

type Floor = { approvedAt: number; removed: boolean };

const floorPath = (host: CloudHost) => join(host.store.dir, 'responder-floor.json');

function floors(host: CloudHost): Record<string, Floor> {
  const path = floorPath(host);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, Floor>) : {};
}

function setFloor(host: CloudHost, id: string, floor: Floor): void {
  if (host.store.stopped || host.locked) throw new AutomationRefusal('your cloud host is stopped or locked');
  writeAtomic(floorPath(host), JSON.stringify({ ...floors(host), [hashName(id)]: floor }));
}

/** The newest time taken for any responder approval or turn-off. The Mac signs past it. */
export const responderNewest = (host: CloudHost): number => Math.max(0, ...Object.values(floors(host)).map((floor) => floor.approvedAt));

const owner = (host: CloudHost) => ({ signer: host.state.owner ?? '', host: host.identity.publicKey });

/** The held setup of one automation, when the owner Mac signed it. */
function heldSetup(host: CloudHost, id: string): ResponderSetup | null {
  const signed = responderSetups(host.store)[id];
  const setup = signed && verifyResponder(signed, owner(host));
  return setup && setup.id === id ? setup : null;
}

function missingFrom(host: CloudHost, id: string): string[] {
  const setup = heldSetup(host, id);
  if (!setup) return ['approval by this Mac'];
  const keys = responderKeys(host.store, id);
  return setup.keys.filter((k) => !keys[k.name]).map((k) => `value for ${k.name}`);
}

/** As many as one confirmation can show. */
const IN_FORCE_LISTED = 20;

function row(host: CloudHost, id: string): HostResponderRow {
  const missing = missingFrom(host, id);
  const held = responderEntries(host.store, id).filter((e) => e.record.canUndo).reverse();
  const inForce = held.slice(0, IN_FORCE_LISTED).map((e) => ({ action: e.record.action, value: e.record.value }));
  return { id, approvedAt: responderSetups(host.store)[id]?.at ?? 0, ready: missing.length === 0, missing, inForce, inForceMore: held.length - inForce.length };
}

export const responderRows = (host: CloudHost): HostResponderRow[] => Object.keys(responderSetups(host.store)).map((id) => row(host, id));

/** Turn it off: its config and keys go, what was waiting is refused, and a run already going sends nothing. The log stays. */
export function removeResponder(host: CloudHost, id: string, at: number): void {
  if (!AUTOMATION_ID.test(id)) throw new AutomationRefusal('that is not an automation id');
  const floor = floors(host)[hashName(id)];
  setFloor(host, id, { approvedAt: Math.max(floor?.approvedAt ?? 0, Number.isSafeInteger(at) ? at : 0), removed: true });
  const holds = !!responderSetups(host.store)[id] || Object.keys(responderKeys(host.store, id)).length > 0;
  // Most automations never had a responder: nothing to delete, and nothing to log.
  if (!holds && !floor) return;
  endResponder(host.store, id);
  if (!holds) return;
  setResponderKeys(host.store, id, {});
  host.audit('responder-removed', { id });
}

function put(host: CloudHost, command: Extract<ResponderCommand, { cmd: 'responder-put' }>): HostResponderRow {
  const setup = verifyResponder(command.approval, owner(host));
  if (!setup) throw new AutomationRefusal('this approval is not signed by the owner Mac');
  const { id } = setup;
  if (!automationStore(host).rows().some((held) => held.id === id)) {
    throw new AutomationRefusal('your cloud host does not hold this automation');
  }
  const at = command.approval.at;
  const floor = floors(host)[hashName(id)];
  if (floor && (at < floor.approvedAt || (at === floor.approvedAt && floor.removed))) {
    throw new AutomationRefusal(STALE_APPROVAL);
  }
  const given = command.keys && typeof command.keys === 'object' ? command.keys : {};
  const secrets: Record<string, string> = {};
  const keys: ResponderKeys = {};
  for (const ref of setup.keys) {
    const value = Object.hasOwn(given, ref.name) ? given[ref.name]! : '';
    if (keyValueProblem(value)) throw new AutomationRefusal(`the key ${ref.name} has no usable value`);
    secrets[ref.name] = value;
    keys[ref.name] = ref.id ? { secret: value, id: ref.id } : { secret: value };
  }
  const problem = secretsProblem(setup, secrets);
  if (problem) throw new AutomationRefusal(problem);
  const held = responderSetups(host.store)[id];
  // First, so a stop partway never leaves an older approval acceptable.
  setFloor(host, id, { approvedAt: at, removed: false });
  // Turned off and on again since the held approval, without this host hearing of the off.
  if (held && command.approval.off > held.off) endResponder(host.store, id);
  // No moment holds one approval's requests with another's keys: keys out, then the config, then keys.
  setResponderKeys(host.store, id, {});
  saveResponderSetup(host.store, id, { ...command.approval, setup });
  setResponderKeys(host.store, id, keys);
  host.audit('responder-approved', { id });
  return row(host, id);
}

/** One responder command from the owner Mac; the responder's row after it, or null when it is gone. */
export function applyResponderCommand(host: CloudHost, command: ResponderCommand): HostResponderRow | null {
  if (command.cmd === 'responder-put') return put(host, command);
  removeResponder(host, String(command.id), command.at);
  return null;
}

/**
 * What a run of this automation is judged with: the approved config, the model
 * key, and the tools' keys without it. Null unless the host serves, the
 * responder is on and everything it needs is here.
 */
export function responderFor(host: CloudHost, id: string): { config: ResponderHostConfig; apiKey: string; keys: ResponderKeys } | null {
  if (!responderOn(host) || !AUTOMATION_ID.test(id)) return null;
  const setup = heldSetup(host, id);
  if (!setup || missingFrom(host, id).length) return null;
  const { [MODEL_KEY]: model, ...keys } = responderKeys(host.store, id);
  return { config: structuredClone(setup.config), apiKey: model!.secret, keys };
}
