import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Test workers per run: SIDEBOARD_TEST_WORKERS when set (CI may pick its own), else half the
 * cores, at most 4. Vitest's default (cores - 1) let four workspaces testing at once run a
 * 64 GB Mac out of memory. The core, CLI, and desktop configs all use this.
 */
export function testWorkers(env: NodeJS.ProcessEnv = process.env, cores = availableParallelism()): number {
  // Whole positive integers only: parseInt would read Vitest-style '50%' as 50 workers.
  const raw = env.SIDEBOARD_TEST_WORKERS?.trim() ?? '';
  const set = /^\d+$/.test(raw) ? Number(raw) : 0;
  if (set > 0 && Number.isSafeInteger(set)) return set;
  return Math.max(1, Math.min(4, Math.floor(cores / 2)));
}

export default defineConfig({
  // Run from a folder below this one, vitest finds this file but would resolve the paths from there.
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Throwaway home (and so store) per test file; drops the calling chat's ids and credentials.
    setupFiles: [fileURLToPath(new URL('src/test-setup.ts', import.meta.url))],
    maxWorkers: testWorkers(),
  },
});
