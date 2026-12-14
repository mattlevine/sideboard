import { describe, expect, it } from 'vitest';
import { projectEnvPrefix as coreProjectEnvPrefix } from '../../../../../../packages/core/src/store/env-scope';
import { normalizeProjects } from '../../../../../../packages/core/src/store/project-profile';
import {
  envKeyStates,
  envPrefixSharers,
  isProjectPath,
  ownProfile,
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

describe('envKeyStates', () => {
  const keys = ['CURSOR_API_KEY', 'SIDEBOARD_APPLE_ID', 'SIDEBOARD_SITE_TOKEN', 'BETA_X', 'APP_X'];
  const owners = {
    SIDEBOARD_APPLE_ID: { repo: '/r/sideboard/' },
    SIDEBOARD_SITE_TOKEN: { repo: '/r/site' },
    BETA_X: { repo: '/r/beta' },
    APP_X: { ambiguous: ['/r/one', '/r/two'] },
  };

  it("tags a key with its recorded owner's project, not by prefix", () => {
    const states = envKeyStates(keys, owners, projects);
    expect(states.get('SIDEBOARD_APPLE_ID')).toEqual({ kind: 'project', project: sideboard });
    expect(states.get('SIDEBOARD_SITE_TOKEN')).toEqual({ kind: 'project', project: sideboardSite });
  });

  it('marks keys whose project is gone as orphaned, and ambiguous ones as ambiguous', () => {
    const states = envKeyStates(keys, owners, projects);
    expect(states.get('BETA_X')).toEqual({ kind: 'orphaned', repo: '/r/beta' });
    expect(states.get('APP_X')).toEqual({ kind: 'ambiguous', repos: ['/r/one', '/r/two'] });
  });

  it('leaves shared keys (no recorded owner) untagged', () => {
    expect(envKeyStates(keys, owners, projects).has('CURSOR_API_KEY')).toBe(false);
    expect(envKeyStates(keys, undefined, projects).size).toBe(0);
  });
});

describe('envPrefixSharers', () => {
  it('lists other projects whose name gives the same env prefix', () => {
    const one = { name: 'app', path: '/r/one', addedAt: '' };
    const two = { name: 'App', path: '/r/two', addedAt: '' };
    expect(envPrefixSharers(one, [one, two, sideboard])).toEqual([two]);
    expect(envPrefixSharers(sideboard, [one, two, sideboard])).toEqual([]);
    const dashes = { name: '--', path: '/r/dashes', addedAt: '' };
    expect(envPrefixSharers(dashes, [dashes, { ...dashes, path: '/r/x' }])).toEqual([]);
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

describe('ownProfile', () => {
  it('finds this project only, with or without a trailing slash, and drops a stored autonomy dial', () => {
    const projects = normalizeProjects({
      '/r/mono/': { notes: 'mono', outbound: { merge: 'never', post: 'ask' } },
      '/r/dial-only': { outbound: { announce: 'allow' } },
    });
    expect(ownProfile(projects, '/r/mono')).toEqual({ notes: 'mono' });
    expect(ownProfile(projects, '/r/mono/web')).toBeUndefined();
    expect(ownProfile(projects, '/r/dial-only')).toBeUndefined();
  });
});
