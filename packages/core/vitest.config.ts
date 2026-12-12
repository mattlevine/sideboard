import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Throwaway home (and so store) per test file; drops the calling chat's ids and credentials.
    setupFiles: ['src/test-setup.ts'],
  },
});
