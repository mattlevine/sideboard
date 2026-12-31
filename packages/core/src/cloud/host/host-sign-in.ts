import type { CodexCli } from '../codex-cli.js';
import { isSignInService, SIGN_IN_ENV, SIGN_IN_LABELS, SIGN_IN_SERVICES, signInAskId, signInItemId, signInRefusal, signInText, type CloudSignInView, type SignInService } from '../sign-in.js';
import type { LaunchEnvRequest } from '../workspace/wire.js';
import type { CloudHost } from './cloud-host.js';
import { codexLaunchValue, codexSignIns } from './codex-sign-in.js';
import { openCards, raiseCard, resolveCard } from './host-journal-ops.js';
import { trialHolds } from './host-prompt-automation-trial.js';
import type { VaultItem } from './host-store.js';
import type { MachineRecord } from './router.js';

/**
 * The cloud host's subscription sign-ins (docs/system/self-hosted-cloud.md
 * §22.3, slices SL2 and SL3). One vault item per service, sealed with the rest of the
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

/** What a launch carries for this item: Claude's token as it is, Codex's login without its refresh token. */
export function launchValue(service: SignInService, item: VaultItem): string | null {
  return service === 'codex' ? codexLaunchValue(item) : item.value;
}

/** Needs you. Raised once: a second turn that needs the same thing adds nothing. */
export function askForSignIn(host: CloudHost, service: SignInService, reason: 'missing' | 'rejected'): void {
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
  const item: VaultItem = { id, project: '', name: SIGN_IN_ENV[service], kind: 'sign-in', harness: service, version, value, cloudOnly: true, refreshedAt: host.now(), generation: 0 };
  host.store.saveVault({ ...vault, items: [...vault.items.filter((i) => i.id !== id), item], receipts });
  host.audit('sign-in-stored', { service, version });
  resolveCard(host, signInAskId(service), 'signed-in');
  // A replaced ChatGPT login is signed out, once the running workspaces hold the new one.
  if (service === 'codex') {
    const next = codexLaunchValue(item);
    if (prior && prior.value !== value) codexSignIns(host).drop(prior, next);
    else codexSignIns(host).push(next);
  }
  return version;
}

type Given = { machineId: string; service: SignInService; version: number; generation: number };

/** Which sign-in each launch got, so a rejection is charged to that one and no newer one. */
const launches = new WeakMap<CloudHost, Map<string, Given>>();
const MAX_LAUNCHES = 2000;

function remember(host: CloudHost, launchId: string, entry: Given): void {
  const map = launches.get(host) ?? new Map<string, Given>();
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
  // ChatGPT's token can be renewed, so that is tried first.
  // A trial pushes nothing: it says why it failed, and the next real run asks.
  const tell = !trialHolds(host, machine.workspaceId);
  if (launch.service === 'codex') return void codexSignIns(host).rejected(launch, tell);
  const vault = host.store.vault();
  const item = stored(vault.items, launch.service, new Set(host.state.revoked));
  // An older sign-in's turn says nothing about the one stored since.
  if (!item || item.version !== launch.version || item.rejectedAt !== undefined) return;
  host.store.saveVault({ ...vault, items: vault.items.map((i) => (i.id === item.id ? { ...i, rejectedAt: host.now() } : i)) });
  host.audit('sign-in-rejected', { service: launch.service, version: item.version, workspace: machine.workspaceId });
  if (tell) askForSignIn(host, launch.service, 'rejected');
}

type Release = NonNullable<CloudHost['launchEnvProvider']>;

/**
 * No sign-in, no turn (§22.8 D4): a Claude or Codex launch is refused unless it
 * carries the sign-in, whatever API key the project has.
 */
export function withSignIn(host: CloudHost, release: Release, cli?: CodexCli): Release {
  const codex = codexSignIns(host);
  if (cli) codex.cli = cli;
  codex.start();
  return async (machine, req: LaunchEnvRequest, launchId) => {
    const service = isSignInService(req.harness) ? req.harness : null;
    const row = host.machines.byMachine(machine.machineId);
    // A locked host, an unknown machine and a harness the workspace does not run are the release's to refuse.
    if (!service || host.locked || !row || (row.harness && row.harness !== req.harness)) return release(machine, req, launchId);
    const current = () => usableSignIn(host.store.vault().items, service, new Set(host.state.revoked));
    const refuse = () => {
      const reason = stored(host.store.vault().items, service, new Set(host.state.revoked))?.rejectedAt === undefined ? 'missing' : 'rejected';
      host.audit('launch-withheld', { machine: machine.machineId, workspace: row.workspaceId, reason: `sign-in ${reason}` });
      if (!trialHolds(host, row.workspaceId)) askForSignIn(host, service, reason);
      return { refused: signInRefusal(service, reason) };
    };
    if (service === 'codex' && current()) {
      await codex.ensureFresh(false, !trialHolds(host, row.workspaceId));
      if (current() && codex.tooOld()) {
        host.audit('launch-withheld', { machine: machine.machineId, workspace: row.workspaceId, reason: 'sign-in not renewed' });
        return { refused: `your cloud host could not renew the ${SIGN_IN_LABELS[service]} sign-in. Send again in a few minutes.` };
      }
    }
    if (!current()) return refuse();
    const released = await release(machine, req, launchId);
    if ('refused' in released) return released;
    // Read again after the release's awaits: it may have been revoked, rejected or renewed meanwhile.
    const item = current();
    const value = item && launchValue(service, item);
    if (!item || !value || !released.env[SIGN_IN_ENV[service]]) return refuse();
    released.env[SIGN_IN_ENV[service]] = value;
    remember(host, launchId, { machineId: machine.machineId, service, version: item.version, generation: item.generation ?? 0 });
    if (service === 'codex') codex.gave(machine.machineId);
    return released;
  };
}
