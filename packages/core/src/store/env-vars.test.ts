import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { updateAppEnvironment } from './app-settings.js';
import {
  classifyEnvKey,
  deleteEnvVar,
  formatEnvDirective,
  formatEnvReminder,
  listEnvKeys,
  projectEnvPrefix,
  projectNameForRepoPath,
  qualifyProjectEnvKey,
  saveEnvironmentPatch,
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
        repoPath: repo,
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

  describe('set_env scope=project resolves back to its project', () => {
    const register = (...names: Array<[name: string, dir: string]>) => {
      const rows = names.map(([name, dir]) => {
        const path = join(dataDir, dir);
        mkdirSync(path, { recursive: true });
        return { path, name, addedAt: '2026-01-01T00:00:00.000Z' };
      });
      writeFileSync(join(dataDir, 'workspaces.json'), JSON.stringify(rows));
    };

    it("refuses a key that would belong to another project's longer prefix", () => {
      register(['alpha', 'alpha'], ['alpha-beta', 'alpha-beta']);
      expect(() =>
        setEnvVar({ key: 'BETA_X', value: 'dummy', scope: 'project', projectName: 'alpha' }),
      ).toThrow(/ALPHA_BETA_X would belong to project "alpha-beta".*not begin with BETA_/);
      expect(listEnvKeys()).toEqual([]);
      expect(setEnvVar({ key: 'X', value: 'dummy', scope: 'project', projectName: 'alpha' }).key).toBe(
        'ALPHA_X',
      );
    });

    it('stores keys for a repo named "project" under PROJECT_, owned by it', () => {
      register(['project', 'project']);
      const saved = setEnvVar({ key: 'X', value: 'dummy', scope: 'project', projectName: 'project' });
      expect(saved.key).toBe('PROJECT_X');
      expect(classifyEnvKey('PROJECT_X')).toEqual({
        scope: 'project',
        project: 'project',
        prefix: 'PROJECT_',
        repoPath: join(dataDir, 'project'),
      });
    });

    it('refuses a project whose name has no letters or digits (its key would be shared)', () => {
      register(['---', 'dashes']);
      expect(() =>
        setEnvVar({ key: 'X', value: 'dummy', scope: 'project', projectName: '---' }),
      ).toThrow(/PROJECT_X would be shared by every project/);
      expect(listEnvKeys()).toEqual([]);
    });

    it('refuses, and lists as ambiguous, a prefix two registered repos share', () => {
      register(['app', 'app-one'], ['app', 'app-two']);
      expect(() =>
        setEnvVar({ key: 'X', value: 'dummy', scope: 'project', projectName: 'app' }),
      ).toThrow(/APP_X would reach no agent: 2 registered projects share the prefix APP_/);
      saveEnvironmentPatch({ APP_X: 'dummy' }); // Settings → Environment saves it, withheld
      expect(classifyEnvKey('APP_X')).toEqual({
        scope: 'project',
        ambiguous: true,
        projects: ['app', 'app'],
      });
    });

    it('records the owner, and lists the key as orphaned once that project is removed', () => {
      register(['alpha', 'alpha'], ['beta', 'beta']);
      setEnvVar({ key: 'X', value: 'dummy', scope: 'project', projectName: 'beta' });
      expect(classifyEnvKey('BETA_X')).toMatchObject({ scope: 'project', project: 'beta' });
      register(['alpha', 'alpha']);
      expect(classifyEnvKey('BETA_X')).toEqual({
        scope: 'project',
        orphaned: true,
        repoPath: join(dataDir, 'beta'),
      });
    });

    it('refuses scope=account for a name with a project prefix, naming the prefix', () => {
      register(['sideboard', 'sideboard']);
      expect(() =>
        setEnvVar({ key: 'SIDEBOARD_TEST', value: 'dummy', scope: 'account' }),
      ).toThrow(/SIDEBOARD_TEST starts with SIDEBOARD_, the env prefix of project "sideboard"/);
      expect(listEnvKeys()).toEqual([]);
      setEnvVar({ key: 'OTHER_TEST', value: 'dummy', scope: 'account' });
      expect(classifyEnvKey('OTHER_TEST')).toEqual({ scope: 'account' });
    });

    it('still deletes a key whatever it resolves to', () => {
      register(['alpha', 'alpha'], ['alpha-beta', 'alpha-beta']);
      updateAppEnvironment({ ALPHA_BETA_X: 'dummy' });
      setEnvVar({ key: 'BETA_X', value: '', scope: 'project', projectName: 'alpha' });
      expect(listEnvKeys()).toEqual([]);
    });
  });
});
