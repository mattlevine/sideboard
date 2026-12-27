import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { appDataDir, defaultAppDataDir, macCloudDir } from './paths.js';
import { chmodOwnerOnly, writePrivateFile } from './private-file.js';

const KEYCHAIN_SERVICE = 'ai.sideboard.app';
const KEYCHAIN_ACCOUNT = 'secret-vault-v1';
const ALG = 'aes-256-gcm';

type EncryptedEnvelope = {
  v: 1;
  alg: typeof ALG;
  iv: string;
  tag: string;
  data: string;
};

let injectedKey: Buffer | null = null;

/** Desktop registers a 32-byte key from Electron safeStorage. */
export function setVaultMasterKey(key: Buffer | null): void {
  injectedKey = key && key.length === 32 ? Buffer.from(key) : null;
}

/**
 * The vault key could not be read, or an encrypted secret file does not open
 * with it. Callers degrade; nothing is written over the file.
 */
export class VaultUnreadableError extends Error {
  readonly code = 'VAULT_UNREADABLE';
  constructor(message: string) {
    super(message);
    this.name = 'VaultUnreadableError';
  }
}

export type KeychainLookup =
  | { status: 'found'; key: Buffer }
  /** `security` said the item does not exist (exit 44). Nothing else counts as absent. */
  | { status: 'absent' }
  /** Timeout, access denied, or an item that is not a 32-byte hex key. */
  | { status: 'error'; message: string };

/** The login Keychain item that holds the vault key. Tests swap in a fake. */
export interface VaultKeychain {
  read(): KeychainLookup;
  /** Add the item. `exists` when it is already there; never overwrites. Throws on other failures. */
  create(key: Buffer): 'created' | 'exists';
  /** Overwrite the item. Only for a key already shown to open every encrypted file. Throws on failure. */
  replace(key: Buffer): void;
}

const SECURITY_ITEM_NOT_FOUND = 44;
const SECURITY_DUPLICATE_ITEM = 45;

function securityFailure(err: unknown): { status: number | null; detail: string } {
  const e = err as { status?: number | null; signal?: string | null; code?: string; stderr?: unknown };
  const status = typeof e?.status === 'number' ? e.status : null;
  const stderr = typeof e?.stderr === 'string' ? e.stderr.trim() : '';
  const detail =
    e?.code === 'ETIMEDOUT' || e?.signal
      ? `timed out (${e.signal ?? e.code})`
      : stderr || (err instanceof Error ? err.message : String(err));
  return { status, detail };
}

function runSecurity(args: string[], timeout: number): string {
  return execFileSync('security', args, {
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const ITEM = ['-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT];

/** The login Keychain through `security`. Exported for its exit-code tests (with `execFileSync` mocked). */
export const securityKeychain: VaultKeychain = {
  read() {
    let out: string;
    try {
      out = runSecurity(['find-generic-password', ...ITEM, '-w'], 5_000).trim();
    } catch (err) {
      const { status, detail } = securityFailure(err);
      if (status === SECURITY_ITEM_NOT_FOUND) return { status: 'absent' };
      return { status: 'error', message: `Keychain read failed: ${detail}` };
    }
    const key = hexKey(out);
    if (key) return { status: 'found', key };
    return { status: 'error', message: 'Keychain item is not a 32-byte hex key' };
  },
  create(key) {
    try {
      runSecurity(['add-generic-password', ...ITEM, '-w', key.toString('hex')], 8_000);
      return 'created';
    } catch (err) {
      const { status, detail } = securityFailure(err);
      if (status === SECURITY_DUPLICATE_ITEM) return 'exists';
      throw new VaultUnreadableError(`Keychain write failed: ${detail}`);
    }
  },
  replace(key) {
    try {
      runSecurity(['add-generic-password', ...ITEM, '-w', key.toString('hex'), '-U'], 8_000);
    } catch (err) {
      throw new VaultUnreadableError(`Keychain write failed: ${securityFailure(err).detail}`);
    }
  },
};

let testKeychain: VaultKeychain | null = null;
let cachedKey: Buffer | null = null;
let failedReadAt = 0;
let failedReadMessage = '';
/** A hung Keychain costs one 5s timeout per this window, not one per settings read. */
const FAILED_READ_TTL_MS = 30_000;

/** Tests only: stand in for the login Keychain (`null` restores "no Keychain under Vitest"). */
export function setVaultKeychainForTests(keychain: VaultKeychain | null): void {
  testKeychain = keychain;
  cachedKey = null;
  failedReadAt = 0;
}

function activeKeychain(): VaultKeychain | null {
  if (testKeychain) return testKeychain;
  // Never talk to the login keychain from unit tests.
  if (process.env.VITEST) return null;
  return process.platform === 'darwin' ? securityKeychain : null;
}

/** Read the Keychain vault key without creating one. `absent` when there is no Keychain. */
export function lookupKeychainVaultKey(): KeychainLookup {
  return activeKeychain()?.read() ?? { status: 'absent' };
}

/**
 * Overwrite the Keychain item with `key`. Desktop calls this only with a key
 * that opens every encrypted file (`planVaultKey`). Returns false on failure.
 */
export function persistVaultKeyInKeychain(key: Buffer): boolean {
  const chain = activeKeychain();
  if (!chain || key.length !== 32) return false;
  try {
    chain.replace(key);
    cachedKey = null;
    return true;
  } catch {
    return false;
  }
}

/** Add the Keychain item when it is missing. Never overwrites. */
export function createVaultKeyInKeychain(key: Buffer): 'created' | 'exists' | 'failed' {
  const chain = activeKeychain();
  if (!chain || key.length !== 32) return 'failed';
  try {
    return chain.create(key);
  } catch {
    return 'failed';
  }
}

function hexKey(value: string | undefined): Buffer | null {
  const trimmed = value?.trim() ?? '';
  if (!/^[0-9a-f]{64}$/i.test(trimmed)) return null;
  return Buffer.from(trimmed, 'hex');
}

function readEnvelope(path: string): EncryptedEnvelope | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return isEnvelope(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function jsonFilesIn(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/**
 * Encrypted secret files that depend on the vault key: every envelope in the
 * app data folder and the cloud state folder, plus `extra`.
 */
export function encryptedSecureFiles(extra: string[] = []): string[] {
  const candidates = new Set([...jsonFilesIn(appDataDir()), ...jsonFilesIn(macCloudDir()), ...extra]);
  return [...candidates].filter((path) => existsSync(path) && readEnvelope(path) !== null).sort();
}

function keychainKey(create: boolean, target?: string): Buffer | null {
  const chain = activeKeychain();
  if (!chain) return null;
  if (cachedKey) return cachedKey;
  if (failedReadAt && Date.now() - failedReadAt < FAILED_READ_TTL_MS) {
    throw new VaultUnreadableError(failedReadMessage);
  }
  const found = chain.read();
  if (found.status === 'found') {
    cachedKey = found.key;
    return found.key;
  }
  if (found.status === 'error') {
    failedReadAt = Date.now();
    failedReadMessage = `Sideboard could not read its vault key from the Keychain (${found.message}). Nothing was changed.`;
    throw new VaultUnreadableError(failedReadMessage);
  }
  if (!create) return null;
  // The one Keychain item belongs to the installed app's store. Another store
  // (a Dev app's, a test's) never creates it.
  if (resolve(appDataDir()) !== resolve(defaultAppDataDir())) {
    throw new VaultUnreadableError(
      `There is no vault key for ${appDataDir()}, and the Keychain item belongs to the installed app's store. Set SIDEBOARD_VAULT_KEY for this store.`,
    );
  }
  // The item is definitely absent. A new key is only safe when nothing is
  // already encrypted with the old one.
  const dependents = encryptedSecureFiles(target ? [target] : []);
  if (dependents.length > 0) {
    throw new VaultUnreadableError(
      `The Keychain has no Sideboard vault key, but ${dependents.map((p) => basename(p)).join(', ')} ${dependents.length === 1 ? 'is' : 'are'} encrypted with one. Sideboard will not make a new key over them. Open the Sideboard app to restore it, or set SIDEBOARD_VAULT_KEY.`,
    );
  }
  const key = randomBytes(32);
  if (chain.create(key) === 'exists') {
    // Another process created it between our read and our add: use theirs.
    const again = chain.read();
    if (again.status !== 'found') {
      throw new VaultUnreadableError('The Keychain vault key appeared but could not be read. Nothing was changed.');
    }
    cachedKey = again.key;
    return again.key;
  }
  cachedKey = key;
  return key;
}

/**
 * AES-256-GCM key for secret files.
 * `SIDEBOARD_SECRET_VAULT=plain` (tests) skips encryption.
 * Throws `VaultUnreadableError` when the Keychain cannot be read. Creates a key
 * only with `create` (a write), when the Keychain item is absent and no
 * encrypted file depends on one.
 */
export function resolveVaultKey(opts: { create?: boolean; target?: string } = {}): Buffer | null {
  if (process.env.SIDEBOARD_SECRET_VAULT === 'plain') return null;
  if (injectedKey) return injectedKey;
  const fromEnv = hexKey(process.env.SIDEBOARD_VAULT_KEY);
  if (fromEnv) return fromEnv;
  return keychainKey(opts.create === true, opts.target);
}

export type VaultKeyPlan = {
  /** Key to register with `setVaultMasterKey`; null leaves the lazy path to resolve it. */
  key: Buffer | null;
  /** Save `key` to safeStorage (`vault.key`). */
  writeFile: boolean;
  /** `replace` overwrites the Keychain (only with a key that opens every file); `create` adds a missing item. */
  keychain: 'keep' | 'create' | 'replace';
  /** Encrypted files `key` does not open. Non-empty means the vault is locked: nothing is persisted. */
  locked: string[];
};

/**
 * Desktop launch: pick the vault key from safeStorage and the Keychain. A key
 * is persisted only when it opens every encrypted file; a Keychain that could
 * not be read is never written.
 */
export function planVaultKey(input: {
  fromFile: Buffer | null;
  chain: KeychainLookup;
  encrypted: string[];
  newKey?: () => Buffer;
  /**
   * False for an unpackaged (Dev) app: its store is its own, but the Keychain
   * item is the installed app's. It never writes the item and never adopts its
   * key for a fresh store; it may still read it to open its own files.
   */
  shareKeychain?: boolean;
}): VaultKeyPlan {
  const share = input.shareKeychain !== false;
  const fromChain = input.chain.status === 'found' ? input.chain.key : null;
  const keychainFor = (key: Buffer): VaultKeyPlan['keychain'] => {
    if (!share) return 'keep';
    if (input.chain.status === 'absent') return 'create';
    if (input.chain.status === 'found' && !input.chain.key.equals(key)) return 'replace';
    return 'keep';
  };
  if (input.encrypted.length === 0) {
    // Nothing depends on a key yet. The installed app prefers the Keychain's,
    // which the CLI shares; a Dev app keeps its own.
    const key = (share ? fromChain : null) ?? input.fromFile ?? (input.newKey ?? (() => randomBytes(32)))();
    return {
      key,
      writeFile: !input.fromFile?.equals(key),
      keychain: share && input.chain.status === 'absent' ? 'create' : 'keep',
      locked: [],
    };
  }
  const candidates = [input.fromFile, fromChain].filter((k): k is Buffer => Boolean(k));
  let best: { key: Buffer; locked: string[] } | null = null;
  for (const key of candidates) {
    const locked = input.encrypted.filter((path) => !secureFileUnlocksWith(path, key));
    if (!best || locked.length < best.locked.length) best = { key, locked };
  }
  if (best && best.locked.length === 0) {
    return { key: best.key, writeFile: !input.fromFile?.equals(best.key), keychain: keychainFor(best.key), locked: [] };
  }
  return { key: best?.key ?? null, writeFile: false, keychain: 'keep', locked: best?.locked ?? input.encrypted };
}

function isEnvelope(value: unknown): value is EncryptedEnvelope {
  if (!value || typeof value !== 'object') return false;
  const o = value as Record<string, unknown>;
  return (
    o.v === 1 &&
    o.alg === ALG &&
    typeof o.iv === 'string' &&
    typeof o.tag === 'string' &&
    typeof o.data === 'string'
  );
}

function encryptJson(value: unknown, key: Buffer): EncryptedEnvelope {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALG, key, iv);
  const plaintext = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    alg: ALG,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: data.toString('base64'),
  };
}

function decryptEnvelope(envelope: EncryptedEnvelope, key: Buffer): unknown {
  const decipher = createDecipheriv(ALG, key, Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.data, 'base64')),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString('utf8')) as unknown;
}

/** Same envelope as the secret files, with an explicit key and no plaintext fallback (the cloud host's vault). */
export function sealJsonWithKey(value: unknown, key: Buffer): string {
  if (key.length !== 32) throw new Error('vault key must be 32 bytes');
  return `${JSON.stringify(encryptJson(value, key))}\n`;
}

/** Throws unless `text` is an envelope that decrypts with `key`. */
export function openJsonWithKey<T>(text: string, key: Buffer): T {
  const parsed = JSON.parse(text) as unknown;
  if (!isEnvelope(parsed)) throw new Error('not an encrypted file');
  return decryptEnvelope(parsed, key) as T;
}

function lockedMessage(path: string): string {
  return `${basename(path)} is encrypted with a vault key this Mac does not have right now. Sideboard left it untouched. Restore the key (Keychain item "${KEYCHAIN_SERVICE}" / "${KEYCHAIN_ACCOUNT}", or vault.key next to it), or move the file aside to start over.`;
}

function decryptWithVaultKey(path: string, envelope: EncryptedEnvelope): unknown {
  const key = resolveVaultKey();
  if (!key) throw new VaultUnreadableError(lockedMessage(path));
  try {
    return decryptEnvelope(envelope, key);
  } catch {
    // A long-lived process may hold a Keychain key the desktop has since repaired.
    if (cachedKey?.equals(key)) {
      cachedKey = null;
      const fresh = resolveVaultKey();
      if (fresh && !fresh.equals(key)) {
        try {
          return decryptEnvelope(envelope, fresh);
        } catch {
          // fall through
        }
      }
    }
    throw new VaultUnreadableError(lockedMessage(path));
  }
}

/** Null when `path` is missing or not JSON. Throws `VaultUnreadableError` when it is encrypted and will not open. */
export function readSecureJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  chmodOwnerOnly(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return null;
  }
  if (!isEnvelope(parsed)) return parsed as T;
  return decryptWithVaultKey(path, parsed) as T;
}

/**
 * Encrypt and write `value` (temp file, then rename). Refuses to replace an
 * encrypted file that the key it would write with does not open.
 */
export function writeSecureJson(path: string, value: unknown): void {
  const existing = existsSync(path) ? readEnvelope(path) : null;
  // A new encrypted file: a long-lived process re-reads the Keychain rather
  // than trust a key cached before the desktop repaired the item.
  if (!existing) cachedKey = null;
  const key = resolveVaultKey({ create: true, target: path });
  if (!existing && key) {
    // Never start a second key in one store: the key must open every encrypted
    // file already there (a Dev app's child without its key, a stale key).
    const others = encryptedSecureFiles().filter((other) => other !== path && !secureFileUnlocksWith(other, key));
    if (others.length > 0) throw new VaultUnreadableError(lockedMessage(others[0]!));
  }
  if (existing) {
    let opens = false;
    if (key) {
      try {
        decryptEnvelope(existing, key);
        opens = true;
      } catch {
        opens = false;
      }
    }
    if (!opens) throw new VaultUnreadableError(lockedMessage(path));
  }
  const body = key ? encryptJson(value, key) : value;
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writePrivateFile(tmp, `${JSON.stringify(body, null, 2)}\n`);
  renameSync(tmp, path);
}

export function isSecureFileEncrypted(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    return isEnvelope(JSON.parse(readFileSync(path, 'utf8')) as unknown);
  } catch {
    return false;
  }
}

/** True if `path` is missing, plaintext, or decrypts with `key`. */
export function secureFileUnlocksWith(path: string, key: Buffer): boolean {
  if (!existsSync(path) || key.length !== 32) return true;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!isEnvelope(parsed)) return true;
    decryptEnvelope(parsed, key);
    return true;
  } catch {
    return false;
  }
}
