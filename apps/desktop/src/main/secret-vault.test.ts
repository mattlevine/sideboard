import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Core from '@sideboard-ai/core';
import type { KeychainLookup, VaultKeychain } from '@sideboard-ai/core';

/** Core from source (the package entry is the built dist); a runtime path keeps it out of this tsconfig. */
const { coreSrc } = vi.hoisted(() => ({
  coreSrc: (rel: string): Promise<Partial<typeof Core>> =>
    import(/* @vite-ignore */ new URL(`../../../../packages/core/src/store/${rel}.ts`, import.meta.url).pathname),
}));

// safeStorage stand-in: reversible, no OS keychain.
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(`enc:${s}`),
    decryptString: (b: Buffer) => b.toString().replace(/^enc:/, ''),
  },
}));
vi.mock('@sideboard-ai/core', async () => ({
  ...(await coreSrc('secure-file')),
  ...(await coreSrc('secret-vault')),
  ...(await coreSrc('paths')),
}));

const secure = (await coreSrc('secure-file')) as typeof Core & {
  setVaultKeychainForTests: (keychain: VaultKeychain | null) => void;
  sealJsonWithKey: (value: unknown, key: Buffer) => string;
};
const { loadSecretVault } = (await coreSrc('secret-vault')) as typeof Core & {
  loadSecretVault: () => { githubPat?: string };
};
const { initDesktopSecretVault } = await import('./secret-vault');

function fakeKeychain(init: { key?: Buffer | null; readError?: string }) {
  const state = { key: init.key ?? null, readError: init.readError ?? null, creates: 0, replaces: 0 };
  const chain: VaultKeychain = {
    read: (): KeychainLookup =>
      state.readError
        ? { status: 'error', message: state.readError }
        : state.key
          ? { status: 'found', key: state.key }
          : { status: 'absent' },
    create: (key) => {
      state.creates += 1;
      if (state.key) return 'exists';
      state.key = key;
      return 'created';
    },
    replace: (key) => {
      state.replaces += 1;
      state.key = key;
    },
  };
  secure.setVaultKeychainForTests(chain);
  return state;
}

let dir: string;
const vaultKeyPath = () => join(dir, 'vault.key');
const secretsPath = () => join(dir, 'secrets.json');
const secretsPath2 = (store: string) => {
  mkdirSync(store, { recursive: true });
  return join(store, 'secrets.json');
};
const writeVaultKey = (key: Buffer) => writeFileSync(vaultKeyPath(), Buffer.from(`enc:${key.toString('hex')}`));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb-desktop-vault-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', dir);
  vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(dir, 'cloud'));
  vi.stubEnv('SIDEBOARD_VAULT_KEY', '');
  secure.setVaultMasterKey(null);
});
afterEach(() => {
  secure.setVaultKeychainForTests(null);
  secure.setVaultMasterKey(null);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('initDesktopSecretVault', () => {
  it('repairs a Keychain item that was overwritten with a wrong key, from vault.key', () => {
    const real = randomBytes(32);
    writeFileSync(secretsPath(), secure.sealJsonWithKey({ githubPat: 'ghp_keep' }, real));
    writeVaultKey(real);
    const chain = fakeKeychain({ key: randomBytes(32) });
    expect(initDesktopSecretVault({ packaged: true })).toEqual({ issue: null });
    expect(chain.key?.equals(real)).toBe(true);
    expect(loadSecretVault().githubPat).toBe('ghp_keep');
  });

  it('a wrong key everywhere: reports it, writes neither store, and leaves secrets.json', () => {
    const sealed = secure.sealJsonWithKey({ githubPat: 'ghp_keep' }, randomBytes(32));
    writeFileSync(secretsPath(), sealed);
    const wrong = randomBytes(32);
    const chain = fakeKeychain({ key: wrong });
    const { issue } = initDesktopSecretVault({ packaged: true });
    expect(issue).toMatch(/cannot open secrets\.json/);
    expect(chain.replaces + chain.creates).toBe(0);
    expect(chain.key?.equals(wrong)).toBe(true);
    expect(existsSync(vaultKeyPath())).toBe(false);
    expect(readFileSync(secretsPath(), 'utf8')).toBe(sealed);
  });

  it('a Keychain that times out is not written; vault.key still unlocks', () => {
    const real = randomBytes(32);
    writeFileSync(secretsPath(), secure.sealJsonWithKey({ githubPat: 'ghp_keep' }, real));
    writeVaultKey(real);
    const chain = fakeKeychain({ readError: 'Keychain read failed: timed out (SIGTERM)' });
    expect(initDesktopSecretVault({ packaged: true })).toEqual({ issue: null });
    expect(chain.replaces + chain.creates).toBe(0);
    expect(loadSecretVault().githubPat).toBe('ghp_keep');
  });

  it('a first launch that loses the create race uses the key the other process wrote', () => {
    const theirs = randomBytes(32);
    let item: Buffer | null = null;
    secure.setVaultKeychainForTests({
      read: () => (item ? { status: 'found', key: item } : { status: 'absent' }),
      create: () => {
        item = theirs;
        return 'exists';
      },
      replace: () => {
        throw new Error('must not overwrite');
      },
    });
    expect(initDesktopSecretVault({ packaged: true })).toEqual({ issue: null });
    expect(readFileSync(vaultKeyPath()).toString()).toBe(`enc:${theirs.toString('hex')}`);
    expect(item).toBe(theirs);
    expect(process.env.SIDEBOARD_VAULT_KEY).toBe(''); // the installed app sets no env key
  });

  it('a Dev app launch leaves the installed app\'s Keychain item and secrets readable', () => {
    const installedKey = randomBytes(32);
    const installed = join(dir, 'installed');
    const dev = join(dir, 'dev-app-data');
    const chain = fakeKeychain({ key: installedKey });
    // The installed app's store, sealed with the Keychain's key.
    vi.stubEnv('SIDEBOARD_APP_DATA', installed);
    writeFileSync(secretsPath2(installed), secure.sealJsonWithKey({ githubPat: 'ghp_installed' }, installedKey));
    // A Dev app's store, sealed with its own vault.key (opens its files, not the installed ones).
    const devKey = randomBytes(32);
    vi.stubEnv('SIDEBOARD_APP_DATA', dev);
    vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(dev, 'cloud'));
    writeFileSync(secretsPath2(dev), secure.sealJsonWithKey({ githubPat: 'ghp_dev' }, devKey));
    writeFileSync(join(dev, 'vault.key'), Buffer.from(`enc:${devKey.toString('hex')}`));

    expect(initDesktopSecretVault({ packaged: false })).toEqual({ issue: null });
    expect(chain.replaces + chain.creates).toBe(0);
    expect(chain.key?.equals(installedKey)).toBe(true);
    expect(loadSecretVault().githubPat).toBe('ghp_dev');
    // Its children get the Dev key by env, not from the Keychain.
    expect(process.env.SIDEBOARD_VAULT_KEY).toBe(devKey.toString('hex'));

    // The installed app's MCP server (no injected key, no env) still opens its vault.
    secure.setVaultMasterKey(null);
    vi.stubEnv('SIDEBOARD_VAULT_KEY', '');
    vi.stubEnv('SIDEBOARD_APP_DATA', installed);
    expect(loadSecretVault().githubPat).toBe('ghp_installed');
  });

  it('a fresh Dev app store gets its own key, not the installed one, and the item is untouched', () => {
    const installedKey = randomBytes(32);
    const chain = fakeKeychain({ key: installedKey });
    expect(initDesktopSecretVault({ packaged: false })).toEqual({ issue: null });
    const own = readFileSync(vaultKeyPath()).toString().replace(/^enc:/, '');
    expect(own).not.toBe(installedKey.toString('hex'));
    expect(process.env.SIDEBOARD_VAULT_KEY).toBe(own);
    expect(chain.replaces + chain.creates).toBe(0);
  });

  it('a fresh Mac gets one key in vault.key and the Keychain', () => {
    const chain = fakeKeychain({ key: null });
    expect(initDesktopSecretVault({ packaged: true })).toEqual({ issue: null });
    expect(chain.creates).toBe(1);
    const fromFile = readFileSync(vaultKeyPath()).toString().replace(/^enc:/, '');
    expect(chain.key?.toString('hex')).toBe(fromFile);
  });
});
