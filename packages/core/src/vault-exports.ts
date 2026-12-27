/**
 * Secret vault key exports (docs/system/safety.md → Secrets), kept out of
 * `index.ts` so that barrel stays under the line cap.
 */
export {
  setVaultMasterKey,
  persistVaultKeyInKeychain,
  createVaultKeyInKeychain,
  lookupKeychainVaultKey,
  encryptedSecureFiles,
  planVaultKey,
  resolveVaultKey,
  secureFileUnlocksWith,
  VaultUnreadableError,
} from './store/secure-file.js';
export type { KeychainLookup, VaultKeychain, VaultKeyPlan } from './store/secure-file.js';
export { secretVaultIssue } from './store/secret-vault.js';
