import { describe, expect, it } from 'vitest';
import {
  envKeyOwner as coreEnvKeyOwner,
  envPrefixOwners as coreEnvPrefixOwners,
  projectEnvPrefix as coreProjectEnvPrefix,
} from '../../../../../../packages/core/src/store/env-scope';
import {
  applyProjectProfilePatch,
  projectOutboundPolicy,
  type ProjectProfileSettings,
} from '../../../../../../packages/core/src/store/project-profile';
import {
  dialAfter,
  envKeyOwners,
  envPrefixSharers,
  isProjectPath,
  OUTBOUND_DIAL_KINDS,
  projectDial,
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
    expect(owners.get('SIDEBOARD_APPLE_ID')).toEqual([sideboard]);
    expect(owners.get('SIDEBOARD_SITE_TOKEN')).toEqual([sideboardSite]);
  });

  it('leaves account keys and unnamed projects untagged', () => {
    const owners = envKeyOwners(keys, projects);
    expect(owners.has('CURSOR_API_KEY')).toBe(false);
    expect(owners.has('PROJECT_X')).toBe(false);
    expect(envKeyOwners(keys, [{ name: '--', path: '/r/dashes', addedAt: '' }]).size).toBe(0);
    expect(envKeyOwners(keys, []).size).toBe(0);
  });

  it('gives PROJECT_ keys to a repo actually named "project"', () => {
    const project = { name: 'project', path: '/r/project', addedAt: '' };
    expect(envKeyOwners(keys, [project]).get('PROJECT_X')).toEqual([project]);
  });

  it('lists every project when two share a prefix (ambiguous: no agent gets the key)', () => {
    const one = { name: 'app', path: '/r/one', addedAt: '' };
    const two = { name: 'App', path: '/r/two', addedAt: '' };
    expect(envKeyOwners(['APP_TOKEN'], [one, two]).get('APP_TOKEN')).toEqual([one, two]);
    expect(envPrefixSharers(one, [one, two, sideboard])).toEqual([two]);
    expect(envPrefixSharers(sideboard, [one, two, sideboard])).toEqual([]);
  });

  it('agrees with core on every key', () => {
    const all = [...projects, { name: 'app', path: '/r/one', addedAt: '' }, { name: 'APP', path: '/r/two', addedAt: '' }];
    const coreOwners = coreEnvPrefixOwners(all);
    for (const key of [...keys, 'APP_TOKEN', 'OTHER']) {
      const core = coreEnvKeyOwner(coreOwners, key)?.repos.map((r) => r.path) ?? [];
      expect(envKeyOwners([key], all).get(key)?.map((p) => p.path) ?? []).toEqual(core);
    }
  });
});

describe('projectDial', () => {
  const name = (key: string) => key.split('/').pop() ?? key;

  it('reports the default when nothing is stored', () => {
    const rows = projectDial({}, '/r/app');
    expect(rows.every((r) => r.policy === 'ask' && !r.own && r.from === null)).toBe(true);
    expect(projectDialSummary(rows, name)).toBe('Autonomy: Ask first for all');
  });

  it('marks this project\'s own choices, in dial order', () => {
    const rows = projectDial({ '/r/app': { outbound: { post: 'never', merge: 'allow' } } }, '/r/app/');
    expect(rows.map((r) => [r.kind, r.policy, r.own])).toEqual([
      ['merge', 'allow', true],
      ['post', 'never', true],
      ['image', 'ask', false],
    ]);
    expect(projectDialSummary(rows, name)).toBe('Merges: Allow · Posts and comments: Never');
  });

  describe('a repo nested inside another project', () => {
    const parent = { '/r/mono': { outbound: { merge: 'allow' } } } as Record<string, ProjectProfileSettings>;
    const child = '/r/mono/apps/web';

    it('follows the parent until it has a profile of its own', () => {
      const merge = projectDial(parent, child)[0];
      expect(merge).toEqual({ kind: 'merge', policy: 'allow', own: false, from: '/r/mono' });
      expect(projectDialSummary(projectDial(parent, child), name)).toBe('Merges: Allow (from mono)');
      const withNotes = { ...parent, [child]: { notes: 'x' } };
      expect(projectDial(withNotes, child)[0]).toMatchObject({ policy: 'ask', from: null });
    });

    it('resets to the parent\'s value, not Ask, when nothing else is stored here', () => {
      const own = { ...parent, [child]: { outbound: { merge: 'never' } } } as typeof parent;
      expect(dialAfter(own, child, { merge: null }, 'merge')).toMatchObject({ policy: 'allow', from: '/r/mono' });
      const ownWithNotes = { ...parent, [child]: { notes: 'x', outbound: { merge: 'never' } } } as typeof parent;
      expect(dialAfter(ownWithNotes, child, { merge: null }, 'merge')).toMatchObject({ policy: 'ask', from: null });
    });

    it('cannot pick Ask over the parent (core does not store Ask)', () => {
      expect(dialAfter(parent, child, { merge: 'ask' }, 'merge').policy).toBe('allow');
      expect(dialAfter(parent, child, { merge: 'never' }, 'merge').policy).toBe('never');
    });
  });

  it('matches what core enforces after every patch', () => {
    const fixtures: Array<Record<string, ProjectProfileSettings>> = [
      {},
      { '/r/mono': { outbound: { merge: 'allow', post: 'never' } } },
      { '/r/mono': { outbound: { merge: 'allow' } }, '/r/mono/apps/web': { notes: 'x' } },
      { '/r/mono': { outbound: { image: 'never' } }, '/r/mono/apps/web': { outbound: { merge: 'never' } } },
      { '/r/mono/': { outbound: { post: 'allow' } } },
    ];
    const paths = ['/r/mono', '/r/mono/apps/web', '/r/mono/apps/web/', '/r/other'];
    const patches = [{}, ...OUTBOUND_DIAL_KINDS.flatMap((kind) =>
      ([null, 'ask', 'allow', 'never'] as const).map((policy) => ({ [kind]: policy })),
    )];
    for (const projects of fixtures) {
      for (const path of paths) {
        for (const patch of patches) {
          const key = path.replace(/\/+$/, '');
          const coreNext = { ...projects };
          const applied = applyProjectProfilePatch(coreNext[key], { outbound: patch });
          if (applied) coreNext[key] = applied;
          else delete coreNext[key];
          for (const kind of OUTBOUND_DIAL_KINDS) {
            expect(dialAfter(projects, path, patch, kind).policy, `${path} ${JSON.stringify(patch)} ${kind}`).toBe(
              projectOutboundPolicy(coreNext, path, kind),
            );
          }
        }
      }
    }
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
