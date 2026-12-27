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
 * Unlock AES secret files with a key kept in Electron safeStorage and the login
 * Keychain so the CLI can decrypt the same files. A key is saved to either
 * store only when it opens every encrypted file (`planVaultKey`); otherwise
 * nothing is written and the reason comes back for the person.
 * Never throws — a vault failure must not block app launch.
 */
export function initDesktopSecretVault(): { issue: string | null } {
  try {
    const keyPath = join(core.appDataDir(), 'vault.key');
    const fromFile = readSafeStorageKey(keyPath);
    const chain = core.lookupKeychainVaultKey();
    const plan = core.planVaultKey({ fromFile, chain, encrypted: core.encryptedSecureFiles() });
    core.setVaultMasterKey(plan.key);
    if (plan.key && plan.writeFile && safeStorage.isEncryptionAvailable()) {
      writeSafeStorageKey(keyPath, plan.key);
    }
    if (plan.key && plan.keychain === 'replace') core.persistVaultKeyInKeychain(plan.key);
    if (plan.key && plan.keychain === 'create') core.createVaultKeyInKeychain(plan.key);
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
