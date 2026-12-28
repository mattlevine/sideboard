import { homedir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { githubAgentAuthDir } from '../../packages/core/src/git/github-agent-auth.ts';
import { mirrorRoot } from '../../packages/core/src/mirror/store.ts';
import { appDataDir, macCloudDir, sideboardHomeDir } from '../../packages/core/src/store/paths.ts';

const stores = { appDataDir, macCloudDir, mirrorRoot, githubAgentAuthDir, sideboardHomeDir };

function expectRefused() {
  for (const [name, dir] of Object.entries(stores)) expect(dir, name).toThrow(/under a test runner/);
}

it('refuses the real store when test setup did not load', () => {
  // Only ever against the check's stand-in home.
  expect(homedir()).toBe(process.env.ISOLATION_STAND_IN_HOME);
  // As a chat's env leaves it: the folder variables name the live store.
  expectRefused();
  // And with none set, the default folders under home.
  for (const name of Object.keys(process.env)) if (name.startsWith('SIDEBOARD_')) vi.stubEnv(name, '');
  expectRefused();
});
