/**
 * Every project without test setup, on purpose: scripts/check-test-isolation.mjs runs the test
 * files that touch `homedir()` this way, against a stand-in home. Nothing else uses this config.
 */
import cli from '../../packages/cli/vitest.config';
import core from '../../packages/core/vitest.config';
import desktop from '../../apps/desktop/vitest.config';
import mobile from '../../apps/mobile/vitest.config';

const bare = (name: string, config: { test?: object }) => ({ ...config, test: { ...config.test, name, setupFiles: [] } });

export default {
  test: { projects: [bare('core', core), bare('cli', cli), bare('desktop', desktop), bare('mobile', mobile)] },
};
