/**
 * Any vitest run started at the repo root, or in a folder with no config of its
 * own, finds this file and runs each package's own config, so test setup (a
 * throwaway HOME, packages/core/src/test-setup.ts) always loads. A new package
 * with tests goes in `projects` with a config that lists that setup file;
 * scripts/check-test-isolation.mjs fails until it does.
 *
 * Imports nothing from vitest, so it loads under any copy of it.
 */
import { fileURLToPath } from 'node:url';
import { testWorkers } from './packages/core/vitest.config';

const project = (dir: string) => fileURLToPath(new URL(dir, import.meta.url));

export default {
  test: {
    projects: ['packages/core', 'packages/cli', 'apps/desktop', 'apps/mobile'].map(project),
    maxWorkers: testWorkers(),
  },
};
