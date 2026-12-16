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

export interface FlyApi {
  /** The orgs this token can use (`GET /v1/tokens/current`); Fly returns no email there. */
  whoami(): Promise<{ orgs: string[] }>;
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
   * A machine with any service is refused, except, with `allowSpritesRoute`, exactly the
   * Sprites stack's one public route (`isSpritesRouteService`, §21.4).
   */
  restartMachine(app: string, id: string, minSecretsVersion?: number, env?: Record<string, string>, opts?: { allowSpritesRoute?: boolean }): Promise<string | undefined>;
  /** The machine's env (no secrets live there): how a second Mac learns the relay device id. */
  getMachineEnv(app: string, id: string): Promise<Record<string, string>>;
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

/**
 * The one public route a Sprites stack's host has (§21.4): `fly machine update
 * --port 443:8080/tcp:tls:http`, which is TCP 443 with TLS and HTTP handlers to
 * 8080. Exactly that and nothing more: no other port, handler or service.
 */
export function isSpritesRouteService(services: unknown): boolean {
  if (!Array.isArray(services) || services.length !== 1) return false;
  const s = services[0] as { protocol?: unknown; internal_port?: unknown; ports?: unknown };
  if (s.protocol !== 'tcp' || s.internal_port !== 8080 || !Array.isArray(s.ports) || s.ports.length !== 1) return false;
  const p = s.ports[0] as { port?: unknown; start_port?: unknown; end_port?: unknown; handlers?: unknown };
  if (p.port !== 443 || p.start_port !== undefined || p.end_port !== undefined || !Array.isArray(p.handlers)) return false;
  return [...p.handlers].map(String).sort().join(',') === 'http,tls';
}
