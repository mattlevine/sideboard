/**
 * The automation machines the router knows while their runs are going
 * (docs/system/cloud-automations-keys.md). At the start of a run that holds
 * keys, the host has the machine make a key and a machine token in memory and
 * pins them, as it does a workspace's; the run's vendor proxy presents both.
 * Such a machine reaches its vendors and nothing else on the router, and is
 * forgotten when the run ends. Nothing is kept on disk.
 */
import { SANDBOX } from '../automation/sandbox.js';
import { parseRekey } from '../sprites/boot-key.js';
import type { SpritesApi } from '../sprites/sprites-api.js';
import type { CloudHost } from './cloud-host.js';
import type { MachineRecord } from './router.js';

const PIN_TIMEOUT_MS = 60_000;

const pinned = new WeakMap<CloudHost, Map<string, MachineRecord>>();

export function automationMachineByToken(host: CloudHost, tokenHash: string): MachineRecord | null {
  return pinned.get(host)?.get(tokenHash) ?? null;
}

/** Pin one run's machine. What it returns forgets the pin, before the machine is stopped. */
export async function pinAutomationMachine(host: CloudHost, sprite: { name: string; api: SpritesApi }): Promise<() => void> {
  const command = [SANDBOX.node, '--no-warnings', SANDBOX.app, '--pin', sprite.name];
  const made = await sprite.api.exec(sprite.name, command, { user: 'root', timeoutMs: PIN_TIMEOUT_MS });
  if (made.exitCode !== 0) throw new Error(`the machine made no key for this run: ${(made.stderr || made.stdout).slice(-200)}`);
  const pin = parseRekey(made.stdout, sprite.name);
  const machines = pinned.get(host) ?? new Map<string, MachineRecord>();
  pinned.set(host, machines);
  machines.set(pin.tokenHash, { machineId: sprite.name, workspaceId: sprite.name, project: 'automation', address: null, bootKey: pin.bootKey, automation: true });
  return () => void machines.delete(pin.tokenHash);
}
