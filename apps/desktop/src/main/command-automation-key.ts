import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { safeStorage } from 'electron';
import { appDataDir, setCommandSealKey } from '@sideboard-ai/core';

/**
 * The key that seals command automations. Only this app can read it: it is held
 * by safeStorage alone, never copied to the Keychain item or environment that
 * the CLI and agent processes read (unlike the vault key). Without it nothing is
 * saved or run; a lost key makes every row ask to be saved again.
 */
export function initCommandSealKey(path: string = join(appDataDir(), 'command-seal.key')): boolean {
  setCommandSealKey(null);
  try {
    if (!safeStorage.isEncryptionAvailable()) return false;
    let hex: string;
    if (existsSync(path)) {
      hex = safeStorage.decryptString(readFileSync(path));
    } else {
      hex = randomBytes(32).toString('hex');
      writeFileSync(path, safeStorage.encryptString(hex), { mode: 0o600 });
    }
    if (!/^[0-9a-f]{64}$/.test(hex)) return false;
    setCommandSealKey(Buffer.from(hex, 'hex'));
    return true;
  } catch (err) {
    console.warn('Command automations are unavailable:', err instanceof Error ? err.message : err);
    return false;
  }
}
