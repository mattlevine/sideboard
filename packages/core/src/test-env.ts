/**
 * Env vars that test setup drops before every test file (see test-setup.ts).
 * Kept side-effect free so test-setup.test.ts can check the same rule.
 */

/** Names that look like a credential: FOO_API_KEY, GH_TOKEN, X_API_KEY_SECRET, … */
const CREDENTIAL_ENV = /(^|_)(API_?KEY|ACCESS_KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)(_|$)/i;

/** Point a tool at a real store or config dir even when HOME moves. */
const REAL_PATH_ENV = new Set([
  'APPDATA',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'GH_CONFIG_DIR',
  'GIT_CONFIG_GLOBAL',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  // Desktop points this at system-ca.pem inside the real store.
  'NODE_EXTRA_CA_CERTS',
]);

/**
 * The calling chat's Sideboard ids and store override (`SIDEBOARD_*`),
 * credentials, and real config paths.
 */
export function isScrubbedTestEnv(name: string): boolean {
  return name.startsWith('SIDEBOARD_') || CREDENTIAL_ENV.test(name) || REAL_PATH_ENV.has(name);
}
