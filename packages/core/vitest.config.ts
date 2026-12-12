import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

/**
 * Test workers per run: SIDEBOARD_TEST_WORKERS when set (CI may pick its own), else half the
 * cores, at most 4. Vitest's default (cores - 1) let four workspaces testing at once run a
 * 64 GB Mac out of memory. The core, CLI, and desktop configs all use this.
 */
export function testWorkers(env: NodeJS.ProcessEnv = process.env, cores = availableParallelism()): number {
  const set = Number.parseInt(env.SIDEBOARD_TEST_WORKERS ?? '', 10);
  if (set > 0) return set;
  return Math.max(1, Math.min(4, Math.floor(cores / 2)));
}

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Throwaway home (and so store) per test file; drops the calling chat's ids and credentials.
    setupFiles: ['src/test-setup.ts'],
    maxWorkers: testWorkers(),
  },
});
