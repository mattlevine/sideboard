import { describe, expect, it } from 'vitest';
import { projectEnvPrefix as coreProjectEnvPrefix } from '../../../../../../packages/core/src/store/env-vars';
import {
  envKeyOwners,
  isProjectPath,
  projectDialOverrides,
  projectDialSummary,
  projectEnvPrefix,
  samePath,
  settingsProjectPaths,
  withProjectPaths,
} from './project-settings-scope';

const sideboard = { name: 'sideboard', path: '/r/sideboard', addedAt: '' };
const sideboardSite = { name: 'sideboard site', path: '/r/site', addedAt: '' };
const blank = { name: '  ', path: '/r/blank', addedAt: '' };
const projects = [sideboard, sideboardSite, blank];

describe('projectEnvPrefix', () => {
  it('matches the core rule that set_env scope=project uses', () => {
    for (const name of ['sideboard', 'My App', 'café-ünï', '  ', '--', 'a'.repeat(60), 'x.y/z']) {
      expect(projectEnvPrefix(name)).toBe(coreProjectEnvPrefix(name));
    }
  });
});

describe('envKeyOwners', () => {
  const keys = ['CURSOR_API_KEY', 'SIDEBOARD_APPLE_ID', 'SIDEBOARD_SITE_TOKEN', 'PROJECT_X'];

  it('tags a key with the project whose prefix it carries, longest prefix first', () => {
    const owners = envKeyOwners(keys, projects);
    expect(owners.get('SIDEBOARD_APPLE_ID')).toBe(sideboard);
    expect(owners.get('SIDEBOARD_SITE_TOKEN')).toBe(sideboardSite);
  });

  it('leaves account keys and unnamed projects untagged', () => {
    const owners = envKeyOwners(keys, projects);
    expect(owners.has('CURSOR_API_KEY')).toBe(false);
    expect(owners.has('PROJECT_X')).toBe(false);
    expect(envKeyOwners(keys, []).size).toBe(0);
  });
});

describe('projectDialOverrides', () => {
  it('reports nothing when every kind is on the default', () => {
    expect(projectDialOverrides(undefined)).toEqual([]);
    expect(projectDialOverrides({ notes: 'x' })).toEqual([]);
    expect(projectDialSummary([])).toBe('Autonomy: Ask first for all');
  });

  it('reports each kind set away from Ask first, in dial order', () => {
    const overrides = projectDialOverrides({ outbound: { post: 'never', merge: 'allow' } });
    expect(overrides).toEqual([
      { kind: 'merge', policy: 'allow' },
      { kind: 'post', policy: 'never' },
    ]);
    expect(projectDialSummary(overrides)).toBe('Merges: Allow · Posting to X: Never');
  });
});

describe('withProjectPaths', () => {
  it('adds sidebar projects that are not registered, once each, keyed without a trailing slash', () => {
    expect(withProjectPaths([sideboard], ['/r/other/', '/r/other', '/r/sideboard/'])).toEqual([
      sideboard,
      { path: '/r/other', name: 'other', addedAt: '' },
    ]);
  });

  it('keeps the list as is when every path is registered or empty', () => {
    const list = [sideboard];
    expect(withProjectPaths(list, ['/r/sideboard/', null, '  '])).toBe(list);
    expect(samePath('/a/b/', '/a/b')).toBe(true);
  });

  it('skips the global chat group and packaged-app cwd', () => {
    expect(isProjectPath('/r/sideboard')).toBe(true);
    for (const p of ['__global__', '/', '.', '', null]) {
      expect(isProjectPath(p)).toBe(false);
    }
    expect(settingsProjectPaths(['/r/b', '__global__', '/r/a', '/r/b', '/'])).toEqual(['/r/a', '/r/b']);
  });
});
