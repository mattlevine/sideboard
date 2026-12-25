import { appendFileSync, existsSync, fsyncSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { openJsonWithKey, sealJsonWithKey } from '../../store/secure-file.js';
import { generateSigningKeyPair, publicKeyFor, type SigningKeyPair } from '../keys.js';
import { parseLogEntry, type LogEntry } from '../revocation-log.js';
import { emptyLedger, verifyLedger, type Ledger } from '../host-ledger.js';
import { nextAuditEntry, parseAuditJsonl, type AuditEntry } from '../audit-log.js';
import type { GithubApp } from '../github/app.js';
import type { CloudMcpPolicy, McpGrantSecrets } from '../mcp-item.js';
import { appendDurable, bodiesMissingFromSpine, cutTornTail, fsyncFile, parsesAsAuditBody, SPINE_LINE } from './audit-files.js';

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
  kind: 'env' | 'cli' | 'connector' | 'mcp' | 'harness';
  version: number;
  value: string;
  cloudOnly: boolean;
  /**
   * The person marked it cloud-only on S2b's approval sheet (or confirmed it
   * since). S1 pushed every Mac key with `cloudOnly: true` and no such
   * confirmation; preview releases only confirmed ones (§2.5 condition 1).
   */
  cloudOnlyConfirmed?: boolean;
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
export type Vault = { v: 1; items: VaultItem[]; receipts?: Record<string, Receipt>; mcp?: VaultMcp; githubApps?: GithubApp[] };

export const IDENTITY_PUB = 'identity.pub';

function writeAtomic(path: string, contents: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, contents, { mode: 0o600 });
  const fd = openSync(tmp, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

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

const SEALED_FILES = ['identity.key', 'relay.key', 'relay-pending.key', 'vault.json'] as const;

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

  constructor(
    readonly dir: string,
    vaultKey: Buffer,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.vaultKey = vaultKey;
    this.auditRepairs = this.repairAudit();
  }

  /** What boot repaired in the audit files after a crash (the host records it in its audit log). */
  readonly auditRepairs: string[];

  /**
   * At boot, before the host's chain check (§19.1 R1): cut a torn last line
   * from the bodies and the spine, then give the bodies a crash left past the
   * spine's tail their rows, as far as they chain from the spine's last hash.
   */
  private repairAudit(): string[] {
    const notes: string[] = [];
    if (cutTornTail(this.path('audit.jsonl'), parsesAsAuditBody) > 0) notes.push('torn-body');
    if (cutTornTail(this.path('audit-spine.jsonl'), (l) => SPINE_LINE.test(l)) > 0) notes.push('torn-spine');
    if (!existsSync(this.path('audit-spine.jsonl'))) return notes;
    const missing = bodiesMissingFromSpine(this.audit(), this.auditSpine());
    if (missing.length > 0) {
      appendDurable(this.path('audit-spine.jsonl'), missing.map((e) => `${e.seq} ${e.hash}\n`).join(''));
      notes.push(`spine-rows:${missing[0]!.seq}-${missing[missing.length - 1]!.seq}`);
    }
    return notes;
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

  audit(): AuditEntry[] {
    const file = this.path('audit.jsonl');
    return existsSync(file) ? parseAuditJsonl(readFileSync(file, 'utf8')) : [];
  }

  appendAudit(last: AuditEntry | null, event: string, data: AuditEntry['data'], time: number): AuditEntry {
    const entry = nextAuditEntry(last, event, data, time);
    // A volume that predates the spine gets it from its bodies, before the first new body. Reading
    // the whole spine on every append would make a flood of records stall the host.
    if (!existsSync(this.path('audit-spine.jsonl'))) this.auditSpine();
    // Group commit: the body now; its spine row once the burst's bodies are fsynced (end of this turn,
    // before any later message is handled), so the spine is never ahead of the bodies on disk.
    if (!this.closed) appendFileSync(this.path('audit.jsonl'), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    this.pendingSpine.push(entry);
    if (this.pendingSpine.length === 1) queueMicrotask(() => this.flushAudit());
    return entry;
  }

  private pendingSpine: AuditEntry[] = [];

  /** fsync the bodies, then write and fsync their spine rows (one of each per burst). */
  flushAudit(): void {
    if (this.pendingSpine.length === 0) return;
    const rows = this.pendingSpine.splice(0);
    fsyncFile(this.path('audit.jsonl'));
    appendDurable(this.path('audit-spine.jsonl'), rows.map((e) => `${e.seq} ${e.hash}\n`).join(''));
  }

  /**
   * The audit chain's hash spine, `(seq, hash)` for every entry ever written,
   * kept after the bodies are rotated away (§19.1 R1), so a retention gap can
   * still be checked against a client's copy. Rebuilt from the bodies once
   * when a volume predates it.
   */
  auditSpine(): { seq: number; hash: string }[] {
    const file = this.path('audit-spine.jsonl');
    if (!existsSync(file)) {
      const rows = this.audit().filter((e) => e.seq > 0);
      this.put(file, rows.map((e) => `${e.seq} ${e.hash}\n`).join(''));
      return rows.map((e) => ({ seq: e.seq, hash: e.hash }));
    }
    const out: { seq: number; hash: string }[] = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const m = SPINE_LINE.exec(line.trim());
      if (m && Number(m[1]) === out.length + 1) out.push({ seq: Number(m[1]), hash: m[2]! });
    }
    // Rows of this turn's bodies, not yet on disk (group commit).
    for (const e of this.pendingSpine) if (e.seq === out.length + 1) out.push({ seq: e.seq, hash: e.hash });
    return out;
  }

  /** Rotate audit bodies before `seq` away; the spine stays. */
  rotateAudit(beforeSeq: number): void {
    this.auditSpine();
    const kept = this.audit().filter((e) => e.seq >= beforeSeq);
    this.put(this.path('audit.jsonl'), kept.map((e) => `${JSON.stringify(e)}\n`).join(''));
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

  /** Lock my cloud: the vault and every credential this host holds are deleted. */
  wipeSecrets(): void {
    if (!this.closed) {
      for (const name of ['vault.json', 'relay.key', 'relay-pending.key']) rmSync(this.path(name), { force: true });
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
