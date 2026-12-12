import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { testWorkers } from '../core/vitest.config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Same throwaway store, home, and env as core (never the real Sideboard store).
    setupFiles: [fileURLToPath(new URL('../core/src/test-setup.ts', import.meta.url))],
    maxWorkers: testWorkers(),
  },
});
