/**
 * What each project's test-isolation.test.ts runs. scripts/check-test-isolation.mjs
 * starts vitest every way it can be started and counts on these failing, and on
 * nothing reaching its stand-in home, when a run is not isolated.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { mirrorRoot } from '../mirror/store.js';
import { appDataDir, macCloudDir, sideboardHomeDir } from '../store/paths.js';
import { isScrubbedTestEnv } from '../test-env.js';

export function probeTestIsolation(project: string): void {
  // Check before writing: a run that is not isolated must leave nothing behind.
  if (!basename(homedir()).startsWith('sb-test-')) {
    throw new Error(`Test setup did not load for ${project}: home is ${homedir()}`);
  }
  const leaked = Object.keys(process.env).filter(isScrubbedTestEnv);
  if (leaked.length > 0) throw new Error(`Test setup left ${leaked.join(', ')} set for ${project}`);
  const dirs = [join(homedir(), '.claude'), appDataDir(), sideboardHomeDir(), macCloudDir(), mirrorRoot()];
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'isolation-probe'), project);
  }
}
