import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appSettingsPath,
  loadAppSettings,
  saveAppSettings,
  saveAppSettingsFromUi,
  updateIntegrationsSettings,
} from './app-settings.js';
import { ensureRemoteHostCredentials } from './device-identity.js';
import { appDataDir, defaultAppDataDir } from './paths.js';
import { loadSecretVault, secretVaultIssue, secretVaultPath } from './secret-vault.js';
import {
  encryptedSecureFiles,
  planVaultKey,
  readSecureJson,
  sealJsonWithKey,
  setVaultKeychainForTests,
  setVaultMasterKey,
  VaultUnreadableError,
  writeSecureJson,
  type KeychainLookup,
  type VaultKeychain,
} from './secure-file.js';

/** In-memory stand-in for the login Keychain item. The real one is never touched. */
function fakeKeychain(init: { key?: Buffer | null; readError?: string } = {}) {
  const state = {
    key: init.key ?? null,
    readError: init.readError ?? null,
    reads: 0,
    creates: 0,
    replaces: 0,
  };
  const chain: VaultKeychain = {
    read(): KeychainLookup {
      state.reads += 1;
      if (state.readError) return { status: 'error', message: state.readError };
      return state.key ? { status: 'found', key: state.key } : { status: 'absent' };
    },
    create(key) {
      state.creates += 1;
      if (state.key) return 'exists';
      state.key = key;
      return 'created';
    },
    replace(key) {
      state.replaces += 1;
      state.key = key;
    },
  };
  setVaultKeychainForTests(chain);
  return state;
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb-vault-key-'));
  // The installed app's default store under a throwaway home: the one store
  // whose Keychain item the lazy path may create.
  vi.stubEnv('HOME', dir);
  vi.stubEnv('SIDEBOARD_APP_DATA', '');
  vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(dir, 'cloud'));
  vi.stubEnv('SIDEBOARD_SECRET_VAULT', '');
  vi.stubEnv('SIDEBOARD_VAULT_KEY', '');
  setVaultMasterKey(null);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  setVaultKeychainForTests(null);
  setVaultMasterKey(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** secrets.json encrypted with `key`, as an earlier launch left it. */
function sealedVault(key: Buffer, vault: Record<string, unknown>): string {
  const path = secretVaultPath();
  writeFileSync(path, sealJsonWithKey(vault, key), { mode: 0o600 });
  return readFileSync(path, 'utf8');
}

describe('vault key: a failed Keychain read never replaces the key', () => {
  it('a Keychain timeout with nothing encrypted yet still creates no key and writes nothing', () => {
    const chain = fakeKeychain({ readError: 'timed out (SIGTERM)' });
    const path = join(appDataDir(), 'mcp-server-secrets.json');
    expect(() => writeSecureJson(path, { a: 1 })).toThrow(VaultUnreadableError);
    expect(chain.creates + chain.replaces).toBe(0);
    expect(existsSync(path)).toBe(false);
  });

  it('a Keychain timeout over an existing vault leaves the item and secrets.json alone', () => {
    const real = randomBytes(32);
    const chain = fakeKeychain({ key: real });
    const before = sealedVault(real, { githubPat: 'ghp_keep' });
    chain.readError = 'timed out (SIGTERM)';
    expect(() => loadSecretVault()).toThrow(VaultUnreadableError);
    expect(loadAppSettings().integrations.githubPat).toBeUndefined();
    expect(chain.key?.equals(real)).toBe(true);
    expect(chain.creates + chain.replaces).toBe(0);
    expect(readFileSync(secretVaultPath(), 'utf8')).toBe(before);
  });

  it('an absent item is not recreated while an encrypted file depends on it', () => {
    const chain = fakeKeychain({ key: null });
    const before = sealedVault(randomBytes(32), { githubPat: 'ghp_keep' });
    const other = join(appDataDir(), 'mcp-server-secrets.json');
    expect(() => writeSecureJson(other, { a: 1 })).toThrow(/secrets\.json is encrypted/);
    expect(chain.creates).toBe(0);
    expect(existsSync(other)).toBe(false);
    expect(readFileSync(secretVaultPath(), 'utf8')).toBe(before);
  });

  it('an encrypted file in the cloud folder also blocks a new key', () => {
    const chain = fakeKeychain({ key: null });
    const cloudKey = join(dir, 'cloud', 'client-key.json');
    writeSecureJsonWith(randomBytes(32), cloudKey, { k: 1 });
    expect(encryptedSecureFiles()).toEqual([cloudKey]);
    expect(() => writeSecureJson(join(appDataDir(), 'x.json'), {})).toThrow(VaultUnreadableError);
    expect(chain.creates).toBe(0);
  });

  it('a definitely absent item on a fresh Mac is created without -U, and the file opens with it', () => {
    const chain = fakeKeychain({ key: null });
    const path = join(appDataDir(), 'mcp-server-secrets.json');
    writeSecureJson(path, { a: 1 });
    expect(chain.creates).toBe(1);
    expect(chain.replaces).toBe(0);
    expect(chain.key).not.toBeNull();
    expect(readSecureJson(path)).toEqual({ a: 1 });
  });

  it('when another process creates the item first, its key is used', () => {
    const theirs = randomBytes(32);
    let item: Buffer | null = null;
    setVaultKeychainForTests({
      read: () => (item ? { status: 'found', key: item } : { status: 'absent' }),
      create: () => {
        item = theirs; // the other process won the race
        return 'exists';
      },
      replace: () => {
        throw new Error('the lazy path must not overwrite');
      },
    });
    const path = join(appDataDir(), 'mcp-server-secrets.json');
    writeSecureJson(path, { a: 1 });
    setVaultMasterKey(theirs);
    expect(readSecureJson(path)).toEqual({ a: 1 });
  });

  it('a hung Keychain is asked once per window, not on every settings read', () => {
    const chain = fakeKeychain({ key: null });
    sealedVault(randomBytes(32), { githubPat: 'ghp_keep' });
    chain.readError = 'timed out (SIGTERM)';
    for (let i = 0; i < 5; i += 1) loadAppSettings();
    expect(chain.reads).toBe(1);
  });
});

describe('vault key: a Dev app store never takes over the installed app\'s Keychain item', () => {
  it('a child of a Dev app (another store, no key) does not create the item', () => {
    const chain = fakeKeychain({ key: null });
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'dev-app-data'));
    expect(appDataDir()).not.toBe(defaultAppDataDir());
    const path = join(appDataDir(), 'mcp-server-secrets.json');
    expect(() => writeSecureJson(path, { a: 1 })).toThrow(/belongs to the installed app/);
    expect(chain.creates + chain.replaces).toBe(0);
    expect(existsSync(path)).toBe(false);
  });

  it('a Dev store\'s child holding the installed key never starts a second key in that store', () => {
    const installed = randomBytes(32);
    fakeKeychain({ key: installed });
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'dev-app-data'));
    const devSecrets = sealedVault(randomBytes(32), { githubPat: 'ghp_dev' });
    const fresh = join(appDataDir(), 'mcp-cloud-grants.json');
    expect(() => writeSecureJson(fresh, { g: 1 })).toThrow(/secrets\.json is encrypted/);
    expect(existsSync(fresh)).toBe(false);
    expect(readFileSync(secretVaultPath(), 'utf8')).toBe(devSecrets);
  });

  it('a long-lived process re-reads the Keychain before creating a new encrypted file', () => {
    const real = randomBytes(32);
    const chain = fakeKeychain({ key: randomBytes(32) }); // the overwritten item
    sealedVault(real, { githubPat: 'ghp_keep' });
    expect(() => loadSecretVault()).toThrow(VaultUnreadableError); // caches the wrong key
    chain.key = real; // the desktop repairs the item; this process still holds the old key
    const fresh = join(appDataDir(), 'mcp-server-secrets.json');
    writeSecureJson(fresh, { a: 1 });
    setVaultMasterKey(real);
    expect(readSecureJson(fresh)).toEqual({ a: 1 });
  });
});

describe('vault key: a wrong key degrades instead of overwriting', () => {
  it('loadAppSettings falls back to settings.json; non-secret saves work; the vault bytes never change', () => {
    fakeKeychain({ key: randomBytes(32) }); // not the key secrets.json was sealed with
    const before = sealedVault(randomBytes(32), { githubPat: 'ghp_keep', remoteHostSecret: 'host-keep' });
    expect(secretVaultIssue()).toMatch(/secrets\.json is encrypted with a vault key this Mac does not have/);
    const loaded = loadAppSettings();
    expect(loaded.integrations.githubPat).toBeUndefined();
    const saved = saveAppSettings({ ...loaded, advanced: { ...loaded.advanced, theme: 'dark' } });
    expect(saved.advanced.theme).toBe('dark');
    expect(readFileSync(appSettingsPath(), 'utf8')).toContain('"dark"');
    expect(() => updateIntegrationsSettings({ githubPat: 'ghp_new' })).toThrow(VaultUnreadableError);
    expect(readFileSync(secretVaultPath(), 'utf8')).toBe(before);
  });

  it('settings loaded without the vault never overwrite it after it becomes readable', () => {
    const real = randomBytes(32);
    const chain = fakeKeychain({ key: randomBytes(32) });
    const before = sealedVault(real, { githubPat: 'ghp_keep', environment: { A: '1' } });
    const loaded = loadAppSettings();
    // The Keychain is repaired between the load and the save.
    chain.key = real;
    setVaultKeychainForTests(chainOf(chain));
    saveAppSettings({ ...loaded, advanced: { ...loaded.advanced, theme: 'light' } });
    expect(readFileSync(secretVaultPath(), 'utf8')).toBe(before);
    expect(loadAppSettings().integrations.githubPat).toBe('ghp_keep');
  });

  it('a Settings save over IPC keeps the mark: a vault restored on disk after the load is not overwritten', () => {
    const key = randomBytes(32);
    fakeKeychain({ key });
    sealedVault(randomBytes(32), { githubPat: 'ghp_lost' }); // locked at load
    const current = loadAppSettings();
    expect(current.integrations.githubPat).toBeUndefined();
    // The renderer's copy comes back through a structured clone (no symbols).
    const fromUi = structuredClone(current);
    fromUi.advanced = { ...fromUi.advanced, theme: 'dark' };
    // secrets.json is restored on disk, readable with the Keychain key, before the save runs.
    const restored = sealedVault(key, { githubPat: 'ghp_keep', environment: { A: '1' } });
    saveAppSettingsFromUi(fromUi, current);
    expect(readFileSync(secretVaultPath(), 'utf8')).toBe(restored);
    expect(readFileSync(appSettingsPath(), 'utf8')).toContain('"dark"');
    const after = loadAppSettings();
    expect(after.integrations.githubPat).toBe('ghp_keep');
    expect(after.environment).toEqual({ A: '1' });
  });

  it('a Settings save over IPC with a readable vault keeps its secrets and ignores secrets the form sends', () => {
    const key = randomBytes(32);
    fakeKeychain({ key });
    sealedVault(key, { githubPat: 'ghp_keep' });
    const current = loadAppSettings();
    const fromUi = structuredClone(current);
    fromUi.integrations = { ...fromUi.integrations, githubPat: 'ghp_from_renderer' };
    fromUi.advanced = { ...fromUi.advanced, theme: 'light' };
    const saved = saveAppSettingsFromUi(fromUi, current);
    expect(saved.advanced.theme).toBe('light');
    expect(loadAppSettings().integrations.githubPat).toBe('ghp_keep');
  });

  it('writeSecureJson refuses to replace a file the current key does not open', () => {
    fakeKeychain({ key: randomBytes(32) });
    const before = sealedVault(randomBytes(32), { githubPat: 'ghp_keep' });
    expect(() => writeSecureJson(secretVaultPath(), {})).toThrow(VaultUnreadableError);
    expect(readFileSync(secretVaultPath(), 'utf8')).toBe(before);
  });

  it('a secrets.json that is not JSON is unreadable, not empty', () => {
    fakeKeychain({ key: randomBytes(32) });
    writeFileSync(secretVaultPath(), '{"v":1,"alg":"aes-256-gcm","iv":"tru', { mode: 0o600 });
    expect(() => loadSecretVault()).toThrow(VaultUnreadableError);
    expect(() => updateIntegrationsSettings({ githubPat: 'ghp_new' })).toThrow(VaultUnreadableError);
    expect(readFileSync(secretVaultPath(), 'utf8')).toBe('{"v":1,"alg":"aes-256-gcm","iv":"tru');
  });
});

describe('remote host credentials over an unreadable vault', () => {
  it('mints nothing: no new host secret or private key over the existing vault', () => {
    fakeKeychain({ key: randomBytes(32) });
    const before = sealedVault(randomBytes(32), { remoteHostSecret: 'host-keep', remoteHostPrivateKey: 'pk-keep' });
    expect(() => ensureRemoteHostCredentials()).toThrow(VaultUnreadableError);
    expect(readFileSync(secretVaultPath(), 'utf8')).toBe(before);
    const disk = existsSync(appSettingsPath()) ? readFileSync(appSettingsPath(), 'utf8') : '';
    expect(disk).not.toMatch(/remoteHostSecret/);
  });

  it('still creates them when secrets.json is absent (first launch)', () => {
    fakeKeychain({ key: null });
    const creds = ensureRemoteHostCredentials();
    expect(creds.hostSecret).toBeTruthy();
    expect(creds.hostPrivateKey).toBeTruthy();
    expect(loadSecretVault().remoteHostPrivateKey).toBe(creds.hostPrivateKey);
  });
});

describe('planVaultKey (desktop launch)', () => {
  const sealed = (key: Buffer, name: string) => {
    const path = join(appDataDir(), name);
    writeSecureJsonWith(key, path, { ok: true });
    return path;
  };

  it('repairs a Keychain item that holds the wrong key from vault.key', () => {
    const real = randomBytes(32);
    const files = [sealed(real, 'secrets.json'), sealed(real, 'slack-workspaces.json')];
    const plan = planVaultKey({ fromFile: real, chain: { status: 'found', key: randomBytes(32) }, encrypted: files });
    expect(plan).toMatchObject({ writeFile: false, keychain: 'replace', locked: [] });
    expect(plan.key?.equals(real)).toBe(true);
  });

  it('restores a missing Keychain item with create, not replace', () => {
    const real = randomBytes(32);
    const plan = planVaultKey({ fromFile: real, chain: { status: 'absent' }, encrypted: [sealed(real, 'secrets.json')] });
    expect(plan.keychain).toBe('create');
  });

  it('never writes a Keychain it could not read', () => {
    const real = randomBytes(32);
    const plan = planVaultKey({
      fromFile: real,
      chain: { status: 'error', message: 'timed out' },
      encrypted: [sealed(real, 'secrets.json')],
    });
    expect(plan).toMatchObject({ keychain: 'keep', locked: [] });
    expect(plan.key?.equals(real)).toBe(true);
  });

  it('persists nothing when no key opens every file', () => {
    const files = [sealed(randomBytes(32), 'secrets.json')];
    const plan = planVaultKey({ fromFile: randomBytes(32), chain: { status: 'found', key: randomBytes(32) }, encrypted: files });
    expect(plan).toMatchObject({ writeFile: false, keychain: 'keep', locked: files });
    const none = planVaultKey({ fromFile: null, chain: { status: 'absent' }, encrypted: files });
    expect(none).toMatchObject({ key: null, writeFile: false, keychain: 'keep', locked: files });
  });

  it('a Dev app never writes the item and never adopts its key for a fresh store', () => {
    const installed = randomBytes(32);
    const own = randomBytes(32);
    const fresh = planVaultKey({
      fromFile: null,
      chain: { status: 'found', key: installed },
      encrypted: [],
      newKey: () => own,
      shareKeychain: false,
    });
    expect(fresh).toMatchObject({ writeFile: true, keychain: 'keep', locked: [] });
    expect(fresh.key?.equals(own)).toBe(true);
    const absent = planVaultKey({ fromFile: own, chain: { status: 'absent' }, encrypted: [], shareKeychain: false });
    expect(absent).toMatchObject({ writeFile: false, keychain: 'keep' });
    const files = [sealed(own, 'secrets.json')];
    const existing = planVaultKey({ fromFile: own, chain: { status: 'found', key: installed }, encrypted: files, shareKeychain: false });
    expect(existing).toMatchObject({ writeFile: false, keychain: 'keep', locked: [] });
    expect(existing.key?.equals(own)).toBe(true);
  });

  it('a fresh Mac gets one new key in both stores', () => {
    const fresh = randomBytes(32);
    const plan = planVaultKey({ fromFile: null, chain: { status: 'absent' }, encrypted: [], newKey: () => fresh });
    expect(plan).toMatchObject({ writeFile: true, keychain: 'create', locked: [] });
    expect(plan.key?.equals(fresh)).toBe(true);
  });
});

function chainOf(state: ReturnType<typeof fakeKeychain>): VaultKeychain {
  return {
    read: () => (state.key ? { status: 'found', key: state.key } : { status: 'absent' }),
    create: (key) => {
      if (state.key) return 'exists';
      state.key = key;
      return 'created';
    },
    replace: (key) => {
      state.key = key;
    },
  };
}

function writeSecureJsonWith(key: Buffer, path: string, value: unknown): void {
  setVaultMasterKey(key);
  try {
    writeSecureJson(path, value);
  } finally {
    setVaultMasterKey(null);
  }
}
