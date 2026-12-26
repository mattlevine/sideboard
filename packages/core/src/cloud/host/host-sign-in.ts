import { CLAUDE_TOKEN_ENV, SIGN_IN_SERVICES, signInAskId, signInItemId, signInRefusal, signInText, type CloudSignInView, type SignInNeed, type SignInService } from '../sign-in.js';
import type { LaunchEnvRequest } from '../workspace/wire.js';
import type { CloudHost } from './cloud-host.js';
import { openCards, raiseCard, resolveCard } from './host-journal-ops.js';
import type { VaultItem } from './host-store.js';
import type { MachineRecord } from './router.js';

/**
 * The cloud host's subscription sign-ins (docs/system/self-hosted-cloud.md
 * §22.3, slice SL2). One vault item per service, sealed with the rest of the
 * vault, written only by the `sign-in` operation, released per launch and only
 * to that service's harness. Revoke and Lock remove it as they remove any
 * vault item. A turn without it does not start, and Needs you asks for one.
 */

/** A service's sign-in as stored, rejected or not; null when there is none or it is revoked. */
function stored(items: VaultItem[], service: SignInService, revoked: ReadonlySet<string>): VaultItem | null {
  const item = items.find((i) => i.id === signInItemId(service) && i.kind === 'sign-in');
  return item && !revoked.has(`${item.id}@${item.version}`) ? item : null;
}

/** The sign-in a launch may have now. */
export function usableSignIn(items: VaultItem[], service: SignInService, revoked: ReadonlySet<string>): VaultItem | null {
  const item = stored(items, service, revoked);
  return item && item.rejectedAt === undefined ? item : null;
}

export function signInViews(items: VaultItem[], revoked: ReadonlySet<string>): CloudSignInView[] {
  return SIGN_IN_SERVICES.map((service) => {
    const item = stored(items, service, revoked);
    return { service, state: !item ? 'none' : item.rejectedAt === undefined ? 'signed-in' : 'rejected', version: item?.version ?? null };
  });
}

/** Needs you. Raised once: a second turn that needs the same thing adds nothing. */
export function askForSignIn(host: CloudHost, service: SignInService, reason: SignInNeed): void {
  const askId = signInAskId(service);
  const open = openCards(host)[askId];
  if (open?.fields.reason === reason) return;
  if (open) resolveCard(host, askId, 'replaced');
  raiseCard(host, { askId, kind: 'sign-in', fields: { service, reason }, display: signInText(service, reason) });
}

/** Store the person's sign-in. The host picks the version, so a new one is never below a revoked one. */
export function storeSignIn(host: CloudHost, service: SignInService, value: string, receipts: NonNullable<ReturnType<CloudHost['store']['vault']>['receipts']>): number {
  const vault = host.store.vault();
  const id = signInItemId(service);
  const prior = vault.items.find((i) => i.id === id);
  const version = Math.max(host.now(), (prior?.version ?? 0) + 1);
  const item: VaultItem = { id, project: '', name: CLAUDE_TOKEN_ENV, kind: 'sign-in', harness: service, version, value, cloudOnly: true };
  host.store.saveVault({ ...vault, items: [...vault.items.filter((i) => i.id !== id), item], receipts });
  host.audit('sign-in-stored', { service, version });
  resolveCard(host, signInAskId(service), 'signed-in');
  return version;
}

/** Which sign-in each launch got, so a rejection is charged to that version and no newer one. */
const launches = new WeakMap<CloudHost, Map<string, { machineId: string; service: SignInService; version: number }>>();
const MAX_LAUNCHES = 2000;

function remember(host: CloudHost, launchId: string, entry: { machineId: string; service: SignInService; version: number }): void {
  const map = launches.get(host) ?? new Map();
  launches.set(host, map);
  map.set(launchId, entry);
  if (map.size > MAX_LAUNCHES) map.delete(map.keys().next().value!);
}

/** A workspace says the vendor refused the sign-in its launch carried (workspace/harness-launch.ts). */
export function signInRejected(host: CloudHost, machine: MachineRecord, launchId: unknown): void {
  const launch = launches.get(host)?.get(String(launchId));
  if (!launch || launch.machineId !== machine.machineId || host.locked) {
    host.audit('sign-in-rejection-ignored', { machine: machine.machineId, workspace: machine.workspaceId });
    return;
  }
  const vault = host.store.vault();
  const item = stored(vault.items, launch.service, new Set(host.state.revoked));
  // An older sign-in's turn says nothing about the one stored since.
  if (!item || item.version !== launch.version || item.rejectedAt !== undefined) return;
  host.store.saveVault({ ...vault, items: vault.items.map((i) => (i.id === item.id ? { ...i, rejectedAt: host.now() } : i)) });
  host.audit('sign-in-rejected', { service: launch.service, version: item.version, workspace: machine.workspaceId });
  askForSignIn(host, launch.service, 'rejected');
}

type Release = NonNullable<CloudHost['launchEnvProvider']>;

/**
 * No sign-in, no turn (§22.8 D4): a Claude launch is refused unless it carries
 * the sign-in, whatever API key the project has.
 */
export function withSignIn(host: CloudHost, release: Release): Release {
  return async (machine, req: LaunchEnvRequest, launchId) => {
    const service: SignInService | null = req.harness === 'claude' ? 'claude' : null;
    const row = host.machines.byMachine(machine.machineId);
    // A locked host, an unknown machine and a harness the workspace does not run are the release's to refuse.
    if (!service || host.locked || !row || (row.harness && row.harness !== req.harness)) return release(machine, req, launchId);
    const refuse = () => {
      const reason: SignInNeed = stored(host.store.vault().items, service, new Set(host.state.revoked))?.rejectedAt === undefined ? 'missing' : 'rejected';
      host.audit('launch-withheld', { machine: machine.machineId, workspace: row.workspaceId, reason: `sign-in ${reason}` });
      askForSignIn(host, service, reason);
      return { refused: signInRefusal(service, reason) };
    };
    if (!usableSignIn(host.store.vault().items, service, new Set(host.state.revoked))) return refuse();
    const released = await release(machine, req, launchId);
    if ('refused' in released) return released;
    // Read again after the release's awaits: it may have been revoked or rejected meanwhile.
    const item = usableSignIn(host.store.vault().items, service, new Set(host.state.revoked));
    if (!item || released.env[CLAUDE_TOKEN_ENV] !== item.value) return refuse();
    remember(host, launchId, { machineId: machine.machineId, service, version: item.version });
    return released;
  };
}
