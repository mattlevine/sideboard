import type { FlyMachine, FlyMachineState, FlyVolume } from './fly-api.js';

/**
 * What the cloud host calls on the workspaces app (docs/system/self-hosted-cloud.md
 * §2.4, §7, §12), with the workspaces-app token (a Fly secret on the host app
 * only, never on a workspace). One HTTP implementation (FlyHttp) and one fake
 * (testing/fake-fly.ts); every check runs against the fake, never an account.
 *
 * Machines API shapes relied on (OpenAPI read 2026-12-14):
 * - `POST …/machines {config: {files: [{guest_path, raw_value}], metadata, restart: {policy: "no"}, mounts}}`;
 *   `files` and `env` persist in the config, so no vault value ever goes there (§6.3);
 * - `POST …/machines/{id}/start`, `…/stop`, `DELETE …/machines/{id}?force=true`;
 * - `GET …/machines/{id}/events`: state transitions with timestamps (metering, §2.4);
 * - `POST|GET …/machines/{id}/metadata/{key}` (the taint, §7);
 * - `GET|POST /v1/apps/{app}/volumes/{id}/snapshots` (the on-demand one is marked beta);
 * - `DELETE /v1/apps/{app}/volumes/{id}`.
 */

export type WorkspaceMachineSpec = {
  name: string;
  region: string;
  image: string;
  guest: { cpuKind: 'shared'; cpus: number; memoryMb: number };
  /** The volume id, mounted at /work. */
  volumeId: string;
  /** Boot files for root: the pinned host key, the machine token, workspace.json. Never a vault value. */
  files: { guestPath: string; rawValue: string }[];
  metadata: Record<string, string>;
  env: Record<string, string>;
  /** A sealed run's machine: the only names its outer network lets through. Unset: the public web. */
  egressDomains?: string[];
};

/** `id` is Fly's event id (a ULID), when Fly gave one. */
export type MachineEvent = { type: string; status: string; timestamp: number; id?: string };

/**
 * The most events Fly's `GET …/machines/{id}/events?limit=` serves: it
 * answers any other limit with `400 … value must be inside range (0, 50]`
 * (found on the Fly fixture, 2026-12-15). The endpoint takes no cursor, so
 * these are the newest 50; the meter needs only those after its last
 * checkpoint (pool-meter.ts).
 */
export const FLY_EVENTS_LIMIT = 50;

export type FlySnapshot = { id: string; createdAt: number; retentionDays: number | null };

export interface WorkspaceFlyApi {
  createWorkspaceVolume(app: string, input: { name: string; region: string; sizeGb: number }): Promise<FlyVolume>;
  listVolumes(app: string): Promise<FlyVolume[]>;
  destroyVolume(app: string, volumeId: string): Promise<void>;
  listSnapshots(app: string, volumeId: string): Promise<FlySnapshot[]>;
  createSnapshot(app: string, volumeId: string): Promise<void>;
  createWorkspaceMachine(app: string, spec: WorkspaceMachineSpec): Promise<FlyMachine & { privateIp?: string }>;
  listMachines(app: string): Promise<FlyMachine[]>;
  getMachine(app: string, id: string): Promise<(FlyMachine & { privateIp?: string }) | null>;
  startMachine(app: string, id: string): Promise<void>;
  stopMachine(app: string, id: string): Promise<void>;
  destroyMachine(app: string, id: string): Promise<void>;
  /** Fly's `wait`, pinned to a machine `version` when given. */
  waitMachine(app: string, id: string, state: FlyMachineState, timeoutSeconds: number, version?: string): Promise<void>;
  /** The newest `limit` events, newest first; `limit` must be in (0, FLY_EVENTS_LIMIT]. */
  machineEvents(app: string, id: string, limit: number): Promise<MachineEvent[]>;
  setMetadata(app: string, id: string, key: string, value: string): Promise<void>;
  /** `deploy --recover`: replace boot files (the new host's pin and a new machine token); the machine restarts on them. */
  replaceMachineFiles(app: string, id: string, files: WorkspaceMachineSpec['files']): Promise<void>;
  getMetadata(app: string, id: string): Promise<Record<string, string>>;
  /**
   * Sprites only (§21.9): renew the platform's keep-awake hold with each lease,
   * so a Sprite whose host stops renewing goes to sleep on its own. Machines
   * have no such hold; their lease is enforced in the machine.
   */
  renewHold?(app: string, id: string, ms: number): Promise<void>;
  /** Sprites only (§21.9): this stack's spend this month, in cents at list prices. Throws when usage is unknown or stale. */
  monthCents?(app: string, sinceMs: number): Promise<number>;
  /** One machine's part of the last `monthCents` reading. */
  machineCents?(id: string): number;
}

export function workspacesAppName(stack: string): string {
  return `${stack}-workspaces`;
}

/** Fly guest sizes the stack names map to; performance and GPU sizes are never offered (§2.4). */
export const WORKSPACE_SIZES = {
  medium: { cpuKind: 'shared', cpus: 2, memoryMb: 2048 },
  large: { cpuKind: 'shared', cpus: 4, memoryMb: 4096 },
} as const;

export type WorkspaceSize = keyof typeof WORKSPACE_SIZES;

export function isWorkspaceSize(size: string): size is WorkspaceSize {
  return Object.prototype.hasOwnProperty.call(WORKSPACE_SIZES, size);
}

/** Fly machine labels (metadata) that identify a stack's workspace machines. */
export const LABELS = {
  stack: 'sideboard-stack',
  role: 'sideboard-role',
  workspace: 'sideboard-workspace',
  op: 'sideboard-op',
  tainted: 'sideboard_tainted',
  project: 'sideboard-project',
  repo: 'sideboard-repo',
  branch: 'sideboard-branch',
  autonomy: 'sideboard-autonomy',
  harness: 'sideboard-harness',
  kind: 'sideboard-kind',
  /** The id of the prompt automation that runs there: a recovered host keeps its limits. */
  promptAutomation: 'sideboard-prompt-automation',
  /** Only on an `open` run's machine: one without it is taken for sealed. */
  openRun: 'sideboard-open-run',
} as const;
