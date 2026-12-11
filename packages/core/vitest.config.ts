import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Drop the calling Sideboard chat's ids so no test writes to its real store.
    setupFiles: ['src/test-setup.ts'],
  },
});
