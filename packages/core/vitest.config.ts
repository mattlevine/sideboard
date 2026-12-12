import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Throwaway store and home per test file; drops the calling chat's ids and credentials.
    setupFiles: ['src/test-setup.ts'],
  },
});
