/**
 * Every test file runs in a throwaway store. Core, desktop, and CLI vitest
 * configs all load this file.
 *
 * Without it, a test that saves settings writes to whatever store
 * `SIDEBOARD_APP_DATA` names, or, when that is unset, to the person's real one
 * (~/Library/Application Support/sideboard). A run once replaced a copied
 * store's settings.json with test fixtures, and tests that read a real,
 * encrypted secrets.json failed with "needs a vault key".
 *
 * This also drops the calling chat's environment: its Sideboard ids (a tool
 * that stamps Needs you or wakes a parent would write to the real store; a test
 * once put a blank "Form" on Needs you), credentials, and a CA bundle path that
 * points into the real store.
 *
 * A test that needs its own store or home still stubs it
 * (`vi.stubEnv('SIDEBOARD_APP_DATA', dir)`); unstubbing returns to this one.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

/** Names that look like a credential: FOO_API_KEY, GH_TOKEN, X_API_KEY_SECRET, … */
const CREDENTIAL_ENV = /(^|_)(API_?KEY|ACCESS_KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)(_|$)/i;

/** Point a tool at a real config dir even when HOME moves. */
const REAL_CONFIG_ENV = [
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
];

for (const name of Object.keys(process.env)) {
  if (name.startsWith('SIDEBOARD_') || CREDENTIAL_ENV.test(name)) delete process.env[name];
}
for (const name of REAL_CONFIG_ENV) delete process.env[name];

const root = mkdtempSync(join(tmpdir(), 'sb-test-'));
const appData = join(root, 'app-data');
const home = join(root, 'home');
mkdirSync(appData, { recursive: true });
mkdirSync(home, { recursive: true });

process.env.SIDEBOARD_APP_DATA = appData;
// os.homedir() reads HOME on macOS and Linux (~/.claude, ~/sideboard/workspaces).
process.env.HOME = home;
if (process.platform === 'win32') {
  process.env.USERPROFILE = home;
  process.env.APPDATA = join(home, 'AppData', 'Roaming');
}

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
