import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { safeStorage } from 'electron';
import { appDataDir, commandSealProblem, setCommandSealKey, setCommandSealProblem } from '@sideboard-ai/core';

const KEY_REFUSED =
  'macOS is not letting Sideboard use its Keychain key, so no command automation runs. Quit Sideboard, open it again and choose Always Allow.';
const KEY_UNREADABLE =
  'Sideboard cannot read the key for command automations on this Mac (a new Mac, a reset Keychain or a damaged file), so none of them runs. Edit one and save it to make a new key, then save each of the others.';

const keyPath = () => join(appDataDir(), 'command-seal.key');

function writeKey(path: string): string {
  const hex = randomBytes(32).toString('hex');
  writeFileSync(path, safeStorage.encryptString(hex), { mode: 0o600 });
  return hex;
}

/**
 * The key that seals command automations. Only this app can read it: it is held
 * by safeStorage alone, never copied to the Keychain item or environment that
 * the CLI and agent processes read (unlike the vault key). Without it nothing is
 * saved or run, and every row says why.
 */
export function initCommandSealKey(path: string = keyPath()): boolean {
  setCommandSealKey(null);
  let reason = KEY_REFUSED;
  try {
    if (safeStorage.isEncryptionAvailable()) {
      if (existsSync(path)) reason = KEY_UNREADABLE;
      const hex = existsSync(path) ? safeStorage.decryptString(readFileSync(path)) : writeKey(path);
      if (/^[0-9a-f]{64}$/.test(hex)) {
        setCommandSealKey(Buffer.from(hex, 'hex'));
        return true;
      }
    }
  } catch (err) {
    console.warn('Command automations are unavailable:', err instanceof Error ? err.message : err);
  }
  setCommandSealProblem(reason);
  return false;
}

/**
 * Asked before a save is confirmed: true when confirming it will make a new key.
 * Reads the key again first, and throws when the Keychain itself is refused:
 * a good key is never replaced for that.
 */
export function commandSealKeyNeedsReplacing(path: string = keyPath()): boolean {
  if (!commandSealProblem() || initCommandSealKey(path)) return false;
  if (!safeStorage.isEncryptionAvailable()) throw new Error(KEY_REFUSED);
  return true;
}

/**
 * The person confirmed a save while the key could not be read: make a new one.
 * The old file is kept beside it. Rows sealed with it then ask to be saved.
 */
export function replaceCommandSealKey(path: string = keyPath()): void {
  // Encrypt first: a Keychain that cannot write keeps the old file where it is.
  const next = safeStorage.encryptString(randomBytes(32).toString('hex'));
  if (existsSync(path)) renameSync(path, `${path}.unreadable-${Date.now()}`);
  writeFileSync(path, next, { mode: 0o600 });
  if (!initCommandSealKey(path)) throw new Error(commandSealProblem() ?? KEY_UNREADABLE);
}
