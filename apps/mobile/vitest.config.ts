import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { testWorkers } from '../../packages/core/vitest.config';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: {
    environment: 'node',
    include: ['*.test.ts'],
    // Same throwaway store, home, and env as core (never the real Sideboard store).
    setupFiles: [fileURLToPath(new URL('../../packages/core/src/test-setup.ts', import.meta.url))],
    maxWorkers: testWorkers(),
  },
});
