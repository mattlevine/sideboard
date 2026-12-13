import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { updateAppEnvironment } from './app-settings.js';
import { GLOBAL_WORKSPACE_ID } from './orchestrator-thread.js';
import {
  applyProjectEnvironment,
  applySharedAppEnvironment,
  classifyEnvKey,
  deleteEnvVar,
  formatEnvDirective,
  formatEnvReminder,
  listEnvKeys,
  projectEnvPrefix,
  projectChildEnv,
  projectNameForRepoPath,
  qualifyProjectEnvKey,
  setEnvVar,
} from './env-vars.js';

describe('project env vars', () => {
  const prevData = process.env.SIDEBOARD_APP_DATA;
  const prevVault = process.env.SIDEBOARD_SECRET_VAULT;
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-env-vars-'));
    process.env.SIDEBOARD_APP_DATA = dataDir;
    process.env.SIDEBOARD_SECRET_VAULT = 'plain';
  });

  afterEach(() => {
    if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevData;
    if (prevVault === undefined) delete process.env.SIDEBOARD_SECRET_VAULT;
    else process.env.SIDEBOARD_SECRET_VAULT = prevVault;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('builds a prefix from the project name', () => {
    expect(projectEnvPrefix('sideboard')).toBe('SIDEBOARD_');
    expect(projectEnvPrefix('My App')).toBe('MY_APP_');
    expect(qualifyProjectEnvKey('SIDEBOARD_', 'APPLE_ID')).toBe('SIDEBOARD_APPLE_ID');
    expect(qualifyProjectEnvKey('SIDEBOARD_', 'SIDEBOARD_APPLE_ID')).toBe('SIDEBOARD_APPLE_ID');
    expect(qualifyProjectEnvKey('SIDEBOARD_', 'sideboard_APPLE_ID')).toBe('SIDEBOARD_APPLE_ID');
  });

  it('stores project keys under the prefix and account keys unchanged', async () => {
    const repo = join(dataDir, 'sideboard');
    mkdirSync(repo, { recursive: true });
    writeFileSync(
      join(dataDir, 'workspaces.json'),
      JSON.stringify([{ path: repo, name: 'sideboard', addedAt: '2026-01-01T00:00:00.000Z' }]),
    );
    expect(projectNameForRepoPath(join(repo, 'apps'))).toBe('sideboard');

    const project = setEnvVar({
      key: 'APPLE_ID',
      value: 'me@example.com',
      scope: 'project',
      projectName: 'sideboard',
    });
    expect(project).toMatchObject({
      key: 'SIDEBOARD_APPLE_ID',
      scope: 'project',
      prefix: 'SIDEBOARD_',
      project: 'sideboard',
    });
    setEnvVar({ key: 'CURSOR_API_KEY', value: 'cursor_test', scope: 'account' });

    expect(listEnvKeys()).toEqual([
      { key: 'CURSOR_API_KEY', scope: 'account' },
      {
        key: 'SIDEBOARD_APPLE_ID',
        scope: 'project',
        project: 'sideboard',
        prefix: 'SIDEBOARD_',
      },
    ]);
    expect(classifyEnvKey('CURSOR_API_KEY')).toEqual({ scope: 'account' });

    const removed = deleteEnvVar({
      key: 'APPLE_ID',
      scope: 'project',
      projectName: 'sideboard',
    });
    expect(removed.deleted).toBe(true);
    expect(removed.key).toBe('SIDEBOARD_APPLE_ID');
    expect(listEnvKeys().map((row) => row.key)).toEqual(['CURSOR_API_KEY']);
  });

  it('does not keep an empty value', () => {
    updateAppEnvironment({ KEEP: 'yes' });
    setEnvVar({ key: 'KEEP', value: '  ', scope: 'account' });
    expect(listEnvKeys()).toEqual([]);
  });

  it('tells the agent the project prefix', () => {
    expect(formatEnvDirective('sideboard')).toContain('SIDEBOARD_');
    expect(formatEnvDirective('sideboard')).toContain('SIDEBOARD_APPLE_ID');
    expect(formatEnvReminder('sideboard')).toContain('scope=project stores SIDEBOARD_<NAME>');
    expect(formatEnvDirective(null)).toContain('scope=account');
  });

  describe('per-project isolation', () => {
    const TEST_KEYS = ['SHARED_TEST', 'ALPHA_TEST', 'BETA_TEST', 'ALPHA_BETA_TEST'];
    let alphaWorktree: string;

    beforeEach(() => {
      // realpath: macOS tmpdir is a /var symlink; linked-worktree lookup canonicalizes.
      const root = realpathSync(dataDir);
      const register = (name: string) => {
        const path = join(root, name.replace(/ /g, '-'));
        mkdirSync(path, { recursive: true });
        return { path, name, addedAt: '2026-01-01T00:00:00.000Z' };
      };
      const alpha = register('alpha');
      writeFileSync(
        join(dataDir, 'workspaces.json'),
        JSON.stringify([alpha, register('beta'), register('alpha beta')]),
      );
      // A linked worktree outside the repo, as Sideboard creates them.
      alphaWorktree = join(root, 'worktrees', 'aarhus');
      mkdirSync(alphaWorktree, { recursive: true });
      writeFileSync(
        join(alphaWorktree, '.git'),
        `gitdir: ${alpha.path}/.git/worktrees/aarhus\n`,
      );
      for (const key of TEST_KEYS) delete process.env[key];
      updateAppEnvironment({
        SHARED_TEST: 'shared',
        ALPHA_TEST: 'a',
        BETA_TEST: 'b',
        ALPHA_BETA_TEST: 'ab',
      });
    });

    afterEach(() => {
      for (const key of TEST_KEYS) delete process.env[key];
    });

    const testKeys = (env: NodeJS.ProcessEnv) =>
      Object.fromEntries(TEST_KEYS.filter((k) => env[k] != null).map((k) => [k, env[k]]));

    it("gives a project's worktree its own keys and shared keys, not another project's", () => {
      expect(projectNameForRepoPath(alphaWorktree)).toBe('alpha');
      expect(testKeys(projectChildEnv(alphaWorktree))).toEqual({
        SHARED_TEST: 'shared',
        ALPHA_TEST: 'a',
      });
      expect(testKeys(projectChildEnv(join(realpathSync(dataDir), 'beta')))).toEqual({
        SHARED_TEST: 'shared',
        BETA_TEST: 'b',
      });
      // `ALPHA_BETA_` is the longer prefix, so that key is "alpha beta"'s, not alpha's.
      expect(testKeys(projectChildEnv(join(realpathSync(dataDir), 'alpha-beta')))).toEqual({
        SHARED_TEST: 'shared',
        ALPHA_BETA_TEST: 'ab',
      });
    });

    it('gives a Global chat and an unregistered path shared keys only', () => {
      expect(testKeys(projectChildEnv(GLOBAL_WORKSPACE_ID))).toEqual({ SHARED_TEST: 'shared' });
      expect(testKeys(projectChildEnv(join(dataDir, 'elsewhere')))).toEqual({
        SHARED_TEST: 'shared',
      });
      expect(testKeys(projectChildEnv(null))).toEqual({ SHARED_TEST: 'shared' });
    });

    it('lets a shell value win, even for a key prefixed for another project', () => {
      process.env.ALPHA_TEST = 'from-shell';
      process.env.BETA_TEST = 'beta-shell';
      expect(testKeys(projectChildEnv(alphaWorktree))).toEqual({
        SHARED_TEST: 'shared',
        ALPHA_TEST: 'from-shell',
        BETA_TEST: 'beta-shell',
      });
    });

    it('keeps project keys out of the app env and takes back fills that are no longer shared', () => {
      const appEnv: NodeJS.ProcessEnv = { ALPHA_TEST: 'from-shell' };
      applySharedAppEnvironment(appEnv);
      expect(testKeys(appEnv)).toEqual({ SHARED_TEST: 'shared', ALPHA_TEST: 'from-shell' });

      updateAppEnvironment({ SHARED_TEST: null });
      applySharedAppEnvironment(appEnv);
      // The shell's value stays; Sideboard's own fill of a deleted key goes.
      expect(testKeys(appEnv)).toEqual({ ALPHA_TEST: 'from-shell' });
    });

    it("adds only the project's keys on top of an env built from the app env", () => {
      const scriptEnv: NodeJS.ProcessEnv = { SHARED_TEST: 'shared' };
      applyProjectEnvironment(scriptEnv, alphaWorktree);
      expect(testKeys(scriptEnv)).toEqual({ SHARED_TEST: 'shared', ALPHA_TEST: 'a' });

      const shell: NodeJS.ProcessEnv = { ALPHA_TEST: 'from-shell' };
      applyProjectEnvironment(shell, alphaWorktree);
      expect(shell.ALPHA_TEST).toBe('from-shell');
    });
  });
});
