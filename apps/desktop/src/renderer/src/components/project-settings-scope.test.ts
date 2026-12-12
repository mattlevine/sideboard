import { describe, expect, it } from 'vitest';
import { projectEnvPrefix as coreProjectEnvPrefix } from '../../../../../../packages/core/src/store/env-vars';
import {
  envKeyProject,
  projectDialOverrides,
  projectDialSummary,
  projectEnvKeys,
  projectEnvPrefix,
  isSettingsProjectPath,
  samePath,
  settingsProjectPaths,
  withProjectPaths,
} from './project-settings-scope';

const sideboard = { name: 'sideboard', path: '/r/sideboard' };
const sideboardSite = { name: 'sideboard site', path: '/r/site' };
const blank = { name: '  ', path: '/r/blank' };
const projects = [sideboard, sideboardSite, blank];

describe('projectEnvPrefix', () => {
  it('matches the core rule that set_env scope=project uses', () => {
    for (const name of ['sideboard', 'My App', 'café-ünï', '  ', '--', 'a'.repeat(60), 'x.y/z']) {
      expect(projectEnvPrefix(name)).toBe(coreProjectEnvPrefix(name));
    }
  });
});

describe('envKeyProject', () => {
  it('tags a key with the project whose prefix it carries, longest prefix first', () => {
    expect(envKeyProject('SIDEBOARD_APPLE_ID', projects)).toBe(sideboard);
    expect(envKeyProject('SIDEBOARD_SITE_TOKEN', projects)).toBe(sideboardSite);
  });

  it('leaves account keys and unnamed projects untagged', () => {
    expect(envKeyProject('CURSOR_API_KEY', projects)).toBeNull();
    expect(envKeyProject('PROJECT_X', projects)).toBeNull();
    expect(envKeyProject('ANY', [])).toBeNull();
  });

  it('lists only the keys stored for one project', () => {
    const keys = ['CURSOR_API_KEY', 'SIDEBOARD_APPLE_ID', 'SIDEBOARD_SITE_TOKEN'];
    expect(projectEnvKeys(keys, sideboard, projects)).toEqual(['SIDEBOARD_APPLE_ID']);
    expect(projectEnvKeys(keys, sideboardSite, projects)).toEqual(['SIDEBOARD_SITE_TOKEN']);
  });
});

describe('projectDialOverrides', () => {
  it('reports nothing when every kind is on the default', () => {
    expect(projectDialOverrides(undefined)).toEqual([]);
    expect(projectDialOverrides({ notes: 'x' })).toEqual([]);
    expect(projectDialSummary(undefined)).toBe('Autonomy: Ask first for all');
  });

  it('reports each kind set away from Ask first, in dial order', () => {
    const profile = { outbound: { post: 'never', merge: 'allow' } } as const;
    expect(projectDialOverrides(profile)).toEqual([
      { kind: 'merge', policy: 'allow' },
      { kind: 'post', policy: 'never' },
    ]);
    expect(projectDialSummary(profile)).toBe('Merges: Allow · Posting to X: Never');
  });
});

describe('withProjectPaths', () => {
  const make = (path: string, name: string) => ({ path, name });

  it('adds sidebar projects that are not registered, once each', () => {
    expect(withProjectPaths([sideboard], ['/r/other/', '/r/other', '/r/sideboard/'], make)).toEqual([
      sideboard,
      { path: '/r/other/', name: 'other' },
    ]);
  });

  it('keeps the list as is when every path is registered or empty', () => {
    const list = [sideboard];
    expect(withProjectPaths(list, ['/r/sideboard/', null, '  '], make)).toBe(list);
    expect(samePath('/a/b/', '/a/b')).toBe(true);
  });

  it('skips the global chat group and packaged-app cwd', () => {
    expect(isSettingsProjectPath('/r/sideboard')).toBe(true);
    for (const p of ['__global__', '/', '.', '', null]) {
      expect(isSettingsProjectPath(p)).toBe(false);
    }
    expect(settingsProjectPaths(['/r/b', '__global__', '/r/a', '/r/b', '/'])).toEqual(['/r/a', '/r/b']);
  });
});
