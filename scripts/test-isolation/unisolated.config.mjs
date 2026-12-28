/**
 * A test run that skips test setup, on purpose, so scripts/check-test-isolation.mjs
 * can see the store refuse it. Nothing else uses this config.
 */
import { fileURLToPath } from 'node:url';

export default {
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: { include: ['unisolated.probe.mjs'] },
};
