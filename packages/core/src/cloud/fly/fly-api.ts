/**
 * What `sideboard cloud` needs from Fly (docs/system/self-hosted-cloud.md §2.3,
 * §9.1, §12), called with the person's own Fly login token. One HTTP
 * implementation (`fly-http.ts`) and one fake (`testing/fake-fly.ts`); every
 * check runs against the fake or recorded responses, never a real account.
 */

export type FlyMachineState = 'created' | 'starting' | 'started' | 'stopping' | 'stopped' | 'destroying' | 'destroyed' | 'replacing' | 'suspended';

/** `version` is the machine's current version (Fly's `instance_id`), which `wait` can be pinned to. */
export type FlyMachine = { id: string; state: FlyMachineState; image: string; region: string; metadata: Record<string, string>; version?: string };

export type FlyVolume = { id: string; name: string; region: string; sizeGb: number; autoBackupEnabled: boolean; snapshotRetention: number };

export type FlyMachineSpec = {
  name: string;
  region: string;
  /** `registry/repo@sha256:…`: pinned by digest (T10). */
  image: string;
  env: Record<string, string>;
  guest: { cpuKind: 'shared' | 'performance'; cpus: number; memoryMb: number };
  mount: { volume: string; path: string };
  metadata: Record<string, string>;
  /** Always none for the cloud host: no `services`, so no public port (§2.4). */
  services: [];
  restart: 'always' | 'no' | 'on-failure';
};

export type FlyExecResult = { stdout: string; stderr: string; exitCode: number };

/** One release of the cloud host: the pinned image (on Sprites, the bundle's digest) and its version. */
export type HostCode = { image: string; release: string };

export interface FlyApi {
  /**
   * `deploy` only, for an app that already exists: finish a setup an earlier create left incomplete (the Sprites
   * host, host-fly.ts). Read-only commands never call it. Fly apps have nothing to finish, so it is optional.
   */
  prepareApp?(name: string): Promise<void>;
  /** The orgs this token can use (`GET /v1/tokens/current`); Fly returns no email there. */
  whoami(): Promise<{ orgs: string[] }>;
  /** The real slug of the person's personal org, which `fly orgs list` calls `personal`. Fly's GraphQL API only. */
  personalOrgSlug?(): Promise<string | null>;
  getApp(name: string): Promise<{ name: string; org: string; network: string } | null>;
  createApp(input: { name: string; org: string; network: string }): Promise<void>;
  deleteApp(name: string): Promise<void>;
  /** Secret names only; Fly never returns values. */
  listSecrets(app: string): Promise<string[]>;
  /** Returns the secrets version; a machine sees it only after an update with `min_secrets_version`. */
  setSecrets(app: string, values: Record<string, string>): Promise<number>;
  unsetSecrets(app: string, names: string[]): Promise<number>;
  listVolumes(app: string): Promise<FlyVolume[]>;
  createVolume(app: string, input: { name: string; region: string; sizeGb: number }): Promise<FlyVolume>;
  listMachines(app: string): Promise<FlyMachine[]>;
  createMachine(app: string, spec: FlyMachineSpec, minSecretsVersion?: number): Promise<FlyMachine>;
  /**
   * Update the machine with its own config and `min_secrets_version`, which
   * restarts it with the current secrets (Fly does not push them to a running machine).
   */
  /**
   * Update the machine (POST …/machines/{id}); returns its new `version`, for `waitMachine`.
   * A machine with any service is refused: the cloud host has no public port (§2.4; on
   * Sprites the host is a Sprite with no route at all, §21.24).
   */
  restartMachine(app: string, id: string, minSecretsVersion?: number, env?: Record<string, string>): Promise<string | undefined>;
  /** The machine's env (no secrets live there): how a second Mac learns the relay device id. */
  getMachineEnv(app: string, id: string): Promise<Record<string, string>>;
  /**
   * `upgrade` (cli/upgrade.ts), on the machine `deploy` made: its disk, secrets and env stay.
   * `stageHost` puts `to` on the host without changing what runs; `switchHost` restarts it on `to`;
   * `revertHost` restarts it on `from`, the code that ran before the switch to `to`, however far that got.
   * Each is safe to repeat.
   * Both restarts return the new machine version, as `restartMachine` does.
   */
  stageHost(app: string, id: string, to: HostCode): Promise<void>;
  switchHost(app: string, id: string, to: HostCode): Promise<string | undefined>;
  revertHost(app: string, id: string, from: HostCode, to: HostCode): Promise<string | undefined>;
  /** With `version`, waits for that machine version, not the one being replaced. */
  waitMachine(app: string, id: string, state: FlyMachineState, timeoutSeconds: number, version?: string): Promise<void>;
  /** The Machines exec endpoint, over TLS to Fly, with the person's token. Not logs. */
  exec(app: string, id: string, cmd: string[]): Promise<FlyExecResult>;
  /** Public and private IPs allocated to the app. The cloud host must have none public. */
  listIps(app: string): Promise<{ address: string; type: string }[]>;
}

export const STACK_LABEL = 'sideboard-stack';

export function hostAppName(stack: string): string {
  return `${stack}-host`;
}

export function stackNetworkName(stack: string): string {
  return `${stack}-cloud`;
}
