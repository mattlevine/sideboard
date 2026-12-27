import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { safeStorage } from 'electron';
import * as core from '@sideboard-ai/core';

function writeSafeStorageKey(path: string, key: Buffer): void {
  writeFileSync(path, safeStorage.encryptString(key.toString('hex')));
  try {
    chmodSync(path, 0o600);
  } catch {
    // ignore
  }
}

function readSafeStorageKey(path: string): Buffer | null {
  if (!existsSync(path) || !safeStorage.isEncryptionAvailable()) return null;
  try {
    const decrypted = safeStorage.decryptString(readFileSync(path)).trim();
    if (/^[0-9a-f]{64}$/i.test(decrypted)) return Buffer.from(decrypted, 'hex');
  } catch {
    return null;
  }
  return null;
}

/**
 * Unlock AES secret files with a key kept in Electron safeStorage and, for the
 * installed app, the login Keychain so the CLI can decrypt the same files. A
 * key is saved to either store only when it opens every encrypted file
 * (`planVaultKey`); otherwise nothing is written and the reason comes back for
 * the person.
 *
 * An unpackaged (Dev) app has its own store but would share the one Keychain
 * item, so it only reads that item: it keeps its key in its own vault.key and
 * hands it to its child processes through SIDEBOARD_VAULT_KEY.
 * Never throws — a vault failure must not block app launch.
 */
export function initDesktopSecretVault(opts: { packaged: boolean }): { issue: string | null } {
  try {
    const keyPath = join(core.appDataDir(), 'vault.key');
    const fromFile = readSafeStorageKey(keyPath);
    const chain = core.lookupKeychainVaultKey();
    const encrypted = core.encryptedSecureFiles();
    const plan = core.planVaultKey({ fromFile, chain, encrypted, shareKeychain: opts.packaged });
    let key = plan.key;
    if (key && opts.packaged && plan.keychain === 'replace') core.persistVaultKeyInKeychain(key);
    if (key && opts.packaged && plan.keychain === 'create' && core.createVaultKeyInKeychain(key) === 'exists') {
      // Another process created the item first: use its key when it opens every file.
      const again = core.lookupKeychainVaultKey();
      if (again.status === 'found' && encrypted.every((path) => core.secureFileUnlocksWith(path, again.key))) {
        key = again.key;
      }
    }
    core.setVaultMasterKey(key);
    const adopted = key !== plan.key;
    if (key && (plan.writeFile || adopted) && safeStorage.isEncryptionAvailable()) {
      writeSafeStorageKey(keyPath, key);
    }
    if (!opts.packaged) {
      if (key) process.env.SIDEBOARD_VAULT_KEY = key.toString('hex');
      else delete process.env.SIDEBOARD_VAULT_KEY;
    }
    if (plan.locked.length > 0) {
      const names = plan.locked.map((path) => path.split('/').pop()).join(', ');
      const chainNote = chain.status === 'error' ? ` ${chain.message}.` : '';
      return {
        issue: `Sideboard cannot open ${names} with the vault key on this Mac, so its saved secrets are unavailable. The files were left untouched.${chainNote} Restore the key (Keychain item "ai.sideboard.app" / "secret-vault-v1", or vault.key in the app data folder), or move the files aside to start over.`,
      };
    }
    return { issue: core.secretVaultIssue() };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn('Secret vault init skipped:', message);
    return { issue: message };
  }
}
