import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { openJsonWithKey, sealJsonWithKey } from '../../store/secure-file.js';
import { generateSigningKeyPair, publicKeyFor, type SigningKeyPair } from '../keys.js';
import { parseLogEntry, type LogEntry } from '../revocation-log.js';
import { emptyLedger, verifyLedger, type Ledger } from '../host-ledger.js';
import type { AuditEntry } from '../audit-log.js';
import type { CloudHarnessId } from '../harnesses.js';
import type { GithubApp } from '../github/app.js';
import type { CloudMcpPolicy, McpGrantSecrets } from '../mcp-item.js';
import { writeAtomic } from './audit-files.js';
import { HostAuditLog, type AuditHead, type AuditLimits } from './audit-store.js';

/**
 * The cloud host's volume (`/data` on Fly). Secret material is encrypted with
 * `SIDEBOARD_CLOUD_VAULT_KEY` (a Fly secret, never on this volume):
 * the identity private key, the relay host secret, and the vault. The rest is
 * public or signed: the identity public key (read by `deploy` through Fly
 * exec), bootstrap public keys, the revocation log, the ledger, the audit log.
 * Every write is atomic (temp file, fsync, rename), so a crash leaves the
 * previous version, never a torn file.
 */

export type VaultItem = {
  /** Stable id across versions, e.g. `env:/repo:ANTHROPIC_API_KEY`. */
  id: string;
  /** Owning project (registered repo path), or '' when shared. */
  project: string;
  name: string;
  kind: 'env' | 'cli' | 'connector' | 'mcp' | 'harness' | 'sign-in';
  /** A `harness` or `sign-in` item's owner (H0): the one harness whose launches may hold it. */
  harness?: CloudHarnessId;
  version: number;
  value: string;
  cloudOnly: boolean;
  /**
   * The person marked it cloud-only on S2b's approval sheet (or confirmed it
   * since). S1 pushed every Mac key with `cloudOnly: true` and no such
   * confirmation; preview releases only confirmed ones (§2.5 condition 1).
   */
  cloudOnlyConfirmed?: boolean;
  /** A `sign-in` item the vendor refused (§22.3): no launch gets it, and the person is asked again. */
  rejectedAt?: number;
  /** ChatGPT's login only: when its tokens were last renewed, how often, and when a rejection last forced it. */
  refreshedAt?: number;
  generation?: number;
  suspectAt?: number | undefined;
};

/** R2: an operation's durable receipt, written with its effect (§19.1). */
export type Receipt = {
  opId: string;
  fp: string;
  owner: string;
  state: 'accepted' | 'applied' | 'refused' | 'forwarded' | 'unknown';
  outcome?: Record<string, unknown>;
  at: number;
};

/**
 * The cloud host's own OAuth grant for one MCP server (§6.2: one grant per
 * host), as this host refreshed it. `basedOn` is the pushed item version whose
 * sign-in it continues; a later push carrying a new sign-in replaces it.
 */
export type HostMcpGrant = {
  basedOn: number;
  url: string;
  version: string;
  state: 'connected' | 'needs-auth';
  errorKind?: string;
  at: number;
  secrets: McpGrantSecrets;
};

/** The MCP broker's state in the vault (S3): this host's grants, and the policy the person's devices set. */
export type VaultMcp = { grants?: Record<string, HostMcpGrant>; policy?: CloudMcpPolicy };

/**
 * `receipts` holds the receipts of vault operations, so effect and receipt are
 * one sealed write. `mcp` is the broker's state (S3), and `githubApps` the person's
 * GitHub App with its private key (S4), sealed with the rest.
 */
export type Vault = { v: 1; items: VaultItem[]; receipts?: Record<string, Receipt>; mcp?: VaultMcp; githubApps?: GithubApp[]; /** Hashes of connected tokens no longer held (connection-release.ts). */ retiredConnections?: string[] };

export const IDENTITY_PUB = 'identity.pub';

export function parseVaultKey(raw: string | undefined): Buffer {
  const text = raw?.trim() ?? '';
  if (/^[0-9a-f]{64}$/i.test(text)) return Buffer.from(text, 'hex');
  const b64 = Buffer.from(text, 'base64');
  if (text && b64.length === 32) return b64;
  throw new Error('SIDEBOARD_CLOUD_VAULT_KEY must be 32 bytes (64 hex characters or base64).');
}

/** A short, non-secret id for a vault key (`rotate vault-key` checks it through exec). */
export function vaultKeyId(key: Buffer): string {
  return createHash('sha256').update('sideboard-cloud/v1/vault-key-id\0').update(key).digest('hex').slice(0, 16);
}

/** The responder's own keys and its action log (host-responder-store.ts). Not vault items: no launch can hold them. */
export const RESPONDER_KEYS_FILE = 'responder-keys.json';
export const RESPONDER_LOG_FILE = 'responder-log.json';

const SEALED_FILES = ['identity.key', 'relay.key', 'relay-pending.key', 'vault.json', 'mirror.key', 'automation.key', RESPONDER_KEYS_FILE, RESPONDER_LOG_FILE] as const;

export class CloudHostStore {
  private vaultKey: Buffer;
  /**
   * Set when the host stops. A stopped host writes nothing, as a stopped
   * process cannot: on Fly a restart ends the process, but an in-process host
   * (tests, the desktop's preview) could otherwise append to the audit chain or
   * the ledger after its successor loaded them, forking both.
   */
  private closed = false;

  close(): void {
    this.closed = true;
  }

  private put(path: string, contents: string): void {
    if (!this.closed) writeAtomic(path, contents);
  }

  /** The bounded audit log on this volume (audit-store.ts). */
  readonly auditLog: HostAuditLog;

  constructor(
    readonly dir: string,
    vaultKey: Buffer,
    opts: { auditLimits?: AuditLimits; now?: () => number } = {},
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.vaultKey = vaultKey;
    this.auditLog = new HostAuditLog(dir, opts.now ?? Date.now, () => this.closed, opts.auditLimits);
  }

  /**
   * `sideboard cloud rotate vault-key` (§6.3, §7). Vault keys carry a
   * generation (`SIDEBOARD_CLOUD_VAULT_KEY` is 0, `…_KEY_<n>` is n); this store
   * uses the highest. Any sealed file still under an older key present in env
   * is re-encrypted with it, so a rotation interrupted at any point finishes on
   * the next boot. A file no present key opens is a stop, never a silent loss.
   */
  adoptOlderKeys(older: Buffer[]): void {
    for (const name of SEALED_FILES) {
      const file = this.path(name);
      if (!existsSync(file)) continue;
      const text = readFileSync(file, 'utf8');
      try {
        openJsonWithKey(text, this.vaultKey);
        continue;
      } catch {
        // Not under the current key.
      }
      const key = older.find((k) => {
        try {
          openJsonWithKey(text, k);
          return true;
        } catch {
          return false;
        }
      });
      if (!key) throw new Error(`${name} opens with no vault key this host has. Not starting.`);
      this.put(file, sealJsonWithKey(openJsonWithKey(text, key), this.vaultKey));
    }
  }

  /** `<generation>:<id>`: what `rotate vault-key` checks through exec. Neither part is secret. */
  publishKeyId(generation: number): void {
    this.put(this.path('vault-key-id'), `${generation}:${vaultKeyId(this.vaultKey)}\n`);
  }

  private path(name: string): string {
    return join(this.dir, name);
  }

  /** Load the identity key, or make one at first boot. The private half never leaves this volume. */
  identity(): SigningKeyPair {
    const file = this.path('identity.key');
    if (existsSync(file)) {
      const { secretKey } = openJsonWithKey<{ secretKey: string }>(readFileSync(file, 'utf8'), this.vaultKey);
      const publicKey = publicKeyFor(secretKey);
      this.put(this.path(IDENTITY_PUB), `${publicKey}\n`);
      return { secretKey, publicKey };
    }
    const pair = generateSigningKeyPair();
    this.put(file, sealJsonWithKey({ secretKey: pair.secretKey }, this.vaultKey));
    this.put(this.path(IDENTITY_PUB), `${pair.publicKey}\n`);
    return pair;
  }

  /** Relay sign-in for this cloud host. The host secret is made here at first boot. */
  /**
   * The relay credentials this host registers with. `relay.key` holds a pair
   * the relay accepted; until then the pair is in `relay-pending.key`, reused
   * only for the env's device id (so a retry after a lost `registered` keeps
   * its host secret), and replaced when `deploy` renewed the enrollment, so a
   * refused registration never pins an old device id.
   */
  relayCredentialsFor(deviceId: string, newSecret: () => string): { deviceId: string; hostSecret: string } {
    const accepted = this.path('relay.key');
    if (existsSync(accepted)) return openJsonWithKey(readFileSync(accepted, 'utf8'), this.vaultKey);
    const pending = this.path('relay-pending.key');
    if (existsSync(pending)) {
      try {
        const creds = openJsonWithKey<{ deviceId: string; hostSecret: string }>(readFileSync(pending, 'utf8'), this.vaultKey);
        if (creds.deviceId === deviceId) return creds;
      } catch {
        // Unreadable (another vault key): replaced below.
      }
    }
    const creds = { deviceId, hostSecret: newSecret() };
    this.put(pending, sealJsonWithKey(creds, this.vaultKey));
    return creds;
  }

  /** The relay answered `registered`: the pending pair is the host's from now on. */
  acceptRelayCredentials(): void {
    const pending = this.path('relay-pending.key');
    if (!this.closed && !existsSync(this.path('relay.key')) && existsSync(pending)) renameSync(pending, this.path('relay.key'));
  }


  bootstrapKeys(): string[] {
    const file = this.path('bootstrap.json');
    if (!existsSync(file)) return [];
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { keys?: unknown };
    return Array.isArray(parsed.keys) ? parsed.keys.filter((k): k is string => typeof k === 'string') : [];
  }

  setBootstrapKeys(keys: string[]): void {
    this.put(this.path('bootstrap.json'), `${JSON.stringify({ keys })}\n`);
  }

  log(): LogEntry[] {
    const file = this.path('log.json');
    if (!existsSync(file)) return [];
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown[];
    return (Array.isArray(parsed) ? parsed : []).map((e) => parseLogEntry(e)).filter((e): e is LogEntry => e !== null);
  }

  saveLog(entries: LogEntry[]): void {
    this.put(this.path('log.json'), `${JSON.stringify(entries)}\n`);
  }

  /** The ledger on this volume, or null when it fails verification (kept for inspection). */
  ledger(identityKey: string): Ledger | null {
    const file = this.path('ledger.json');
    if (!existsSync(file)) return emptyLedger();
    try {
      return verifyLedger(JSON.parse(readFileSync(file, 'utf8')), identityKey);
    } catch {
      return null;
    }
  }

  saveLedger(ledger: Ledger): void {
    this.put(this.path('ledger.json'), `${JSON.stringify(ledger)}\n`);
  }

  /** Every retained audit entry. The whole log in memory: tests read it, the host never does (`auditLog`). */
  audit(): AuditEntry[] {
    return this.auditLog.all();
  }

  appendAudit(last: AuditHead | null, event: string, data: AuditEntry['data'], time: number): AuditEntry {
    const entry = this.auditLog.append(last, event, data, time);
    this.tell(event, data);
    return entry;
  }

  /** Told of each audit record as it is written, and of a refusal its budget leaves unwritten. */
  readonly heard = new Set<(event: string, data: AuditEntry['data']) => void>();

  tell(event: string, data: AuditEntry['data']): void {
    for (const listener of this.heard) listener(event, data);
  }

  /** fsync the bodies, then write and fsync their spine rows (one of each per burst). */
  flushAudit(): void {
    this.auditLog.flush();
  }

  /**
   * The audit chain's hash spine, `(seq, hash)`, kept after the bodies are
   * gone (§19.1 R1), so a retention gap can still be checked against a
   * client's copy. All of it in memory, as `audit()`.
   */
  auditSpine(): AuditHead[] {
    return this.auditLog.spineAll();
  }

  /** Rotate audit bodies before `seq` away; the spine stays. */
  rotateAudit(beforeSeq: number): void {
    this.auditLog.rotate(beforeSeq);
  }

  /** Receipts of operations with no vault effect (answers to the stack's own cards). */
  /** The owner Mac's default permission mode (§8.1), as it last told this host. */
  macDefaults(): { autonomy?: 'default' | 'full'; at?: number } {
    const file = this.path('mac-defaults.json');
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { autonomy?: 'default' | 'full'; at?: number }) : {};
  }

  saveMacDefaults(defaults: { autonomy: 'default' | 'full'; at: number }): void {
    this.put(this.path('mac-defaults.json'), `${JSON.stringify(defaults)}\n`);
  }

  /** Who leads each workspace (host/host-lead.ts): opaque ids and numbers, nothing secret. */
  leadFile<T>(): T | null {
    const file = this.path('lead.json');
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : null;
  }

  saveLeadFile(value: unknown): void {
    this.put(this.path('lead.json'), `${JSON.stringify(value)}\n`);
  }

  receipts(): Record<string, Receipt> {
    const file = this.path('receipts.json');
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, Receipt>) : {};
  }

  saveReceipts(receipts: Record<string, Receipt>): void {
    this.put(this.path('receipts.json'), `${JSON.stringify(receipts)}\n`);
  }

  vault(): Vault {
    const file = this.path('vault.json');
    if (!existsSync(file)) return { v: 1, items: [] };
    return openJsonWithKey<Vault>(readFileSync(file, 'utf8'), this.vaultKey);
  }

  saveVault(vault: Vault): void {
    this.put(this.path('vault.json'), sealJsonWithKey(vault, this.vaultKey));
    if (!this.closed) this.vaultChanged();
  }

  private readonly vaultListeners = new Set<() => void>();

  /** Called after every vault write and wipe (the MCP broker re-reads, and closes what a change withdrew). */
  onVaultChanged(listener: () => void): () => void {
    this.vaultListeners.add(listener);
    return () => this.vaultListeners.delete(listener);
  }

  private vaultChanged(): void {
    for (const listener of this.vaultListeners) {
      try {
        listener();
      } catch {
        // A listener's failure never undoes or blocks a vault write.
      }
    }
  }

  /**
   * The key the Mac's mirrored chats are encrypted with on this volume
   * (host/host-mirror-store.ts). Its own key, sealed under the vault key like
   * the vault, so a vault-key rotation re-encrypts one small file and Lock
   * destroys the only way to read the copy.
   */
  mirrorKey(): Buffer {
    return this.dataKey('mirror.key');
  }

  /** The same for the automations and their keys (host/host-automation-store.ts). */
  automationKey(): Buffer {
    return this.dataKey('automation.key');
  }

  private dataKey(name: 'mirror.key' | 'automation.key'): Buffer {
    const file = this.path(name);
    if (existsSync(file)) return Buffer.from(openJsonWithKey<{ key: string }>(readFileSync(file, 'utf8'), this.vaultKey).key, 'base64');
    const key = randomBytes(32);
    this.put(file, sealJsonWithKey({ key: key.toString('base64') }, this.vaultKey));
    return key;
  }

  /** A file sealed under the vault key, or null. One that does not open throws. */
  readSealed<T>(name: typeof RESPONDER_KEYS_FILE | typeof RESPONDER_LOG_FILE): T | null {
    const file = this.path(name);
    return existsSync(file) ? openJsonWithKey<T>(readFileSync(file, 'utf8'), this.vaultKey) : null;
  }

  /** Throws when nothing would be written: a caller that must record before it acts then does not act. */
  writeSealed(name: typeof RESPONDER_KEYS_FILE | typeof RESPONDER_LOG_FILE, value: unknown): void {
    if (this.closed || this.locked()) throw new Error('this cloud host is stopped or locked; nothing is written');
    this.put(this.path(name), sealJsonWithKey(value, this.vaultKey));
  }

  /** A stopped host writes nothing (`close`). */
  get stopped(): boolean {
    return this.closed;
  }

  /** Lock my cloud: the vault, every credential this host holds, and its copies of the Mac's chats and automations are deleted. */
  wipeSecrets(): void {
    if (!this.closed) {
      for (const name of ['vault.json', 'relay.key', 'relay-pending.key', 'mirror.key', 'automation.key', 'lead.json', 'automation-claims.json', RESPONDER_KEYS_FILE, RESPONDER_LOG_FILE]) rmSync(this.path(name), { force: true });
      for (const dir of ['mirror', 'automations']) rmSync(this.path(dir), { recursive: true, force: true });
      this.vaultChanged();
    }
  }

  locked(): boolean {
    return existsSync(this.path('locked'));
  }

  markLocked(): void {
    this.put(this.path('locked'), `${Date.now()}\n`);
  }
}
