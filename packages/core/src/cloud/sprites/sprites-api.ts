/**
 * What the Sprites provider needs from Fly Sprites (Sprites 2, API version
 * `2026-12-01`, docs/system/self-hosted-cloud.md §21). One client is bound to
 * one token, and the platform enforces that token's scope; the shapes below
 * are the ones the phase 0 spikes measured (§21.1, §21.17, §21.18).
 *
 * One HTTP implementation (sprites-http.ts) and one fake that enforces the
 * measured limits (testing/fake-sprites.ts). Every check runs against the
 * fake; only the fixture (`scripts/cloud-sec/sprites-fixture.sh`) touches a
 * real org.
 */

export const SPRITES_API = 'https://api.sprites.dev';
export const SPRITES_API_VERSION = '2026-12-01';

/** `warm`: stopped with its runtime kept; `suspended`: memory saved to disk; `cold`: disk only. */
export type SpriteStatus = 'running' | 'warm' | 'suspended' | 'cold' | 'error' | 'deleting';

export type SpriteAction =
  | 'read'
  | 'exec'
  | 'fs'
  | 'console'
  | 'checkpoint'
  | 'restore'
  | 'fork'
  | 'start'
  | 'stop'
  | 'destroy'
  | 'services'
  | 'mailbox'
  | 'create'
  | 'update'
  | 'automations'
  | 'proxy';

export type Sprite = {
  name: string;
  status: SpriteStatus;
  labels: string[];
  /** `autoIdle`: `warm` stops idle Sprites without saving memory (§21.3: what workspaces inherit from the template). */
  config: { autoIdle?: string | boolean; imageUrl?: string };
  spendLimitCents: number | null;
  createdAt: number;
  lastStartAt: number | null;
  lastRunningAt: number | null;
};

export type SpriteCheckpoint = { id: string; createdAt: number; comment?: string };

/** A domain rule, a preset, or an address rule (raw TCP to a public address, not intercepted). */
export type NetworkRule = { action: 'allow' | 'deny'; domain: string } | { include: string } | { address: string; protocol: 'tcp'; port: number };

export type TokenPrivilege = 'usage.read' | 'service.proxy' | 'sprite.full_access';

/** `POST /v1/tokens`: a child of the presenting token, never wider than it (§21.3). */
export type TokenSpec = {
  description: string;
  /** Seconds, at most a year. */
  ttl: number;
  namePrefix?: string;
  /** Sprite name, or `*`, to the actions allowed on it. */
  sprites?: Record<string, SpriteAction[]>;
  /** Creates (forks included) the token may make, ever. A token with one cannot mint children. */
  maxSprites?: number;
  privileges?: TokenPrivilege[];
};

export type MintedToken = { id: string; token: string; expiresAt: string | null };

export type TokenInfo = { id: string; description: string; revoked: boolean; createdAt: string; lastUsedAt: string | null };

export type ExecResult = { exitCode: number; stdout: string; stderr: string };

export class SpritesApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(`Sprites API ${status} ${code}: ${message}`);
  }
}

export function isNotFound(err: unknown): boolean {
  return err instanceof SpritesApiError && err.status === 404;
}

/** One client, bound to one token. Every call is checked by the platform against that token. */
export interface SpritesApi {
  listSprites(): Promise<Sprite[]>;
  getSprite(name: string): Promise<Sprite | null>;
  createSprite(input: { name: string; labels?: string[]; config?: Sprite['config'] }): Promise<Sprite>;
  /** A new Sprite from a checkpoint: it gets the source's labels, config and network policy, not its spend limit (§21.17). */
  forkSprite(source: string, checkpointId: string, newName: string): Promise<Sprite>;
  destroySprite(name: string): Promise<void>;
  startSprite(name: string): Promise<void>;
  stopSprite(name: string, opts: { cold: boolean }): Promise<void>;
  /** Holds it running (starting it if stopped) for at most an hour. */
  keepAwake(name: string, durationMs: number): Promise<{ until: number }>;
  releaseKeepAwake(name: string): Promise<void>;
  exec(name: string, argv: string[], opts?: { user?: string; timeoutMs?: number }): Promise<ExecResult>;
  /** Starts a stopped Sprite (measured): never used to deliver a credential (§21.3). */
  writeFile(name: string, path: string, data: string, mode?: string): Promise<void>;
  getPolicy(name: string): Promise<NetworkRule[]>;
  setPolicy(name: string, rules: NetworkRule[]): Promise<void>;
  listCheckpoints(name: string): Promise<SpriteCheckpoint[]>;
  createCheckpoint(name: string, comment?: string): Promise<SpriteCheckpoint>;
  deleteCheckpoint(name: string, id: string): Promise<void>;
  restoreCheckpoint(name: string, id: string): Promise<void>;
  /** Labels, config and spend limits need the org login; a restricted token gets 403 (§21.3). */
  updateSprite(name: string, patch: { labels?: string[]; config?: Sprite['config']; spendLimitCents?: number | null }): Promise<void>;
  mintToken(spec: TokenSpec): Promise<MintedToken>;
  revokeToken(id: string): Promise<void>;
  listTokens(): Promise<TokenInfo[]>;
}
