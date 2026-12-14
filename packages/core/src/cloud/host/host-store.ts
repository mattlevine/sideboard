import { appendFileSync, existsSync, fsyncSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openJsonWithKey, sealJsonWithKey } from '../../store/secure-file.js';
import { generateSigningKeyPair, publicKeyFor, type SigningKeyPair } from '../keys.js';
import { parseLogEntry, type LogEntry } from '../revocation-log.js';
import { emptyLedger, verifyLedger, type Ledger } from '../host-ledger.js';
import { nextAuditEntry, parseAuditJsonl, type AuditEntry } from '../audit-log.js';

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

/** `receipts` holds the receipts of vault operations, so effect and receipt are one sealed write. */
export type Vault = { v: 1; items: VaultItem[]; receipts?: Record<string, Receipt> };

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

export class CloudHostStore {
  constructor(
    readonly dir: string,
    private readonly vaultKey: Buffer,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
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
      writeAtomic(this.path(IDENTITY_PUB), `${publicKey}\n`);
      return { secretKey, publicKey };
    }
    const pair = generateSigningKeyPair();
    writeAtomic(file, sealJsonWithKey({ secretKey: pair.secretKey }, this.vaultKey));
    writeAtomic(this.path(IDENTITY_PUB), `${pair.publicKey}\n`);
    return pair;
  }

  /** Relay sign-in for this cloud host. The host secret is made here at first boot. */
  relayCredentials(make: () => { deviceId: string; hostSecret: string }): { deviceId: string; hostSecret: string } {
    const file = this.path('relay.key');
    if (existsSync(file)) return openJsonWithKey(readFileSync(file, 'utf8'), this.vaultKey);
    const creds = make();
    writeAtomic(file, sealJsonWithKey(creds, this.vaultKey));
    return creds;
  }

  bootstrapKeys(): string[] {
    const file = this.path('bootstrap.json');
    if (!existsSync(file)) return [];
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { keys?: unknown };
    return Array.isArray(parsed.keys) ? parsed.keys.filter((k): k is string => typeof k === 'string') : [];
  }

  setBootstrapKeys(keys: string[]): void {
    writeAtomic(this.path('bootstrap.json'), `${JSON.stringify({ keys })}\n`);
  }

  log(): LogEntry[] {
    const file = this.path('log.json');
    if (!existsSync(file)) return [];
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown[];
    return (Array.isArray(parsed) ? parsed : []).map((e) => parseLogEntry(e)).filter((e): e is LogEntry => e !== null);
  }

  saveLog(entries: LogEntry[]): void {
    writeAtomic(this.path('log.json'), `${JSON.stringify(entries)}\n`);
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
    writeAtomic(this.path('ledger.json'), `${JSON.stringify(ledger)}\n`);
  }

  audit(): AuditEntry[] {
    const file = this.path('audit.jsonl');
    return existsSync(file) ? parseAuditJsonl(readFileSync(file, 'utf8')) : [];
  }

  appendAudit(last: AuditEntry | null, event: string, data: AuditEntry['data'], time: number): AuditEntry {
    const entry = nextAuditEntry(last, event, data, time);
    this.auditSpine();
    appendFileSync(this.path('audit.jsonl'), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    appendFileSync(this.path('audit-spine.jsonl'), `${entry.seq} ${entry.hash}\n`, { mode: 0o600 });
    return entry;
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
      writeAtomic(file, rows.map((e) => `${e.seq} ${e.hash}\n`).join(''));
      return rows.map((e) => ({ seq: e.seq, hash: e.hash }));
    }
    const out: { seq: number; hash: string }[] = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const [seq, hash] = line.trim().split(' ');
      if (seq && hash && Number(seq) === out.length + 1) out.push({ seq: Number(seq), hash });
    }
    return out;
  }

  /** Rotate audit bodies before `seq` away; the spine stays. */
  rotateAudit(beforeSeq: number): void {
    this.auditSpine();
    const kept = this.audit().filter((e) => e.seq >= beforeSeq);
    writeAtomic(this.path('audit.jsonl'), kept.map((e) => `${JSON.stringify(e)}\n`).join(''));
  }

  /** Receipts of operations with no vault effect (answers to the stack's own cards). */
  receipts(): Record<string, Receipt> {
    const file = this.path('receipts.json');
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, Receipt>) : {};
  }

  saveReceipts(receipts: Record<string, Receipt>): void {
    writeAtomic(this.path('receipts.json'), `${JSON.stringify(receipts)}\n`);
  }

  vault(): Vault {
    const file = this.path('vault.json');
    if (!existsSync(file)) return { v: 1, items: [] };
    return openJsonWithKey<Vault>(readFileSync(file, 'utf8'), this.vaultKey);
  }

  saveVault(vault: Vault): void {
    writeAtomic(this.path('vault.json'), sealJsonWithKey(vault, this.vaultKey));
  }

  /** Lock my cloud: the vault and every credential this host holds are deleted. */
  wipeSecrets(): void {
    for (const name of ['vault.json', 'relay.key']) rmSync(this.path(name), { force: true });
  }

  locked(): boolean {
    return existsSync(this.path('locked'));
  }

  markLocked(): void {
    writeAtomic(this.path('locked'), `${Date.now()}\n`);
  }
}
