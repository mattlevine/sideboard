/**
 * Every test file runs in a throwaway home, so the Sideboard store (which
 * follows HOME when `SIDEBOARD_APP_DATA` is unset) is throwaway too. Core,
 * desktop, and CLI vitest configs all load this file.
 *
 * Without it, a test that saves settings writes to whatever store
 * `SIDEBOARD_APP_DATA` names, or, when that is unset, to the person's real one
 * (~/Library/Application Support/sideboard). A run once replaced a copied
 * store's settings.json with test fixtures, and tests that read a real,
 * encrypted secrets.json failed with "needs a vault key".
 *
 * This also drops the calling chat's environment (test-env.ts): its Sideboard
 * ids (a tool that stamps Needs you or wakes a parent would write to the real
 * store; a test once put a blank "Form" on Needs you), credentials, and paths
 * into real config dirs or the real store.
 *
 * A test that needs its own store or home still stubs `HOME` or
 * `SIDEBOARD_APP_DATA`; restoring returns to this one.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { isScrubbedTestEnv } from './test-env.js';

for (const name of Object.keys(process.env)) {
  if (isScrubbedTestEnv(name)) delete process.env[name];
}

const home = mkdtempSync(join(tmpdir(), 'sb-test-'));
// os.homedir() reads HOME on macOS and Linux, USERPROFILE on Windows.
process.env.HOME = home;
process.env.USERPROFILE = home;

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});
