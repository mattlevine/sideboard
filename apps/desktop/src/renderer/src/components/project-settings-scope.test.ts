import { describe, expect, it } from 'vitest';
import { projectEnvPrefix as coreProjectEnvPrefix } from '../../../../../../packages/core/src/store/env-vars';
import {
  applyProjectProfilePatch,
  type ProjectProfileSettings,
} from '../../../../../../packages/core/src/store/project-profile';
import { resolveOutboundPolicy } from '../../../../../../packages/core/src/store/outbound-autonomy';
import {
  allProjectsDial,
  allProjectsReset,
  dialAfter,
  envKeyOwners,
  isProjectPath,
  OUTBOUND_DIAL_KINDS,
  projectDial,
  projectDialSummary,
  projectEnvPrefix,
  projectSetsDial,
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

describe('projectDial', () => {
  const name = (key: string) => key.split('/').pop() ?? key;

  it('reports the default when nothing is stored', () => {
    const rows = projectDial({}, '/r/app');
    expect(rows.every((r) => r.policy === 'ask' && r.source === 'default' && r.from === null)).toBe(true);
    expect(projectDialSummary(rows, name)).toBe('Autonomy: Ask first for all');
    expect(projectSetsDial(rows)).toBe(false);
  });

  it('marks this project\'s own choices, in dial order', () => {
    const rows = projectDial({ '/r/app': { outbound: { post: 'never', merge: 'allow' } } }, '/r/app/');
    expect(rows.map((r) => [r.kind, r.policy, r.source])).toEqual([
      ['merge', 'allow', 'own'],
      ['post', 'never', 'own'],
      ['image', 'ask', 'default'],
    ]);
    expect(projectDialSummary(rows, name)).toBe('Merges: Allow · Posts and comments: Never');
    expect(projectSetsDial(rows)).toBe(true);
  });

  describe('a repo nested inside another project', () => {
    const parent = { '/r/mono': { outbound: { merge: 'allow' } } } as Record<string, ProjectProfileSettings>;
    const child = '/r/mono/apps/web';

    it('follows the parent for each kind it does not set', () => {
      const merge = projectDial(parent, child)[0];
      expect(merge).toEqual({ kind: 'merge', policy: 'allow', source: 'parent', from: '/r/mono' });
      expect(projectDialSummary(projectDial(parent, child), name)).toBe('Merges: Allow (from mono)');
      const withNotes = { ...parent, [child]: { notes: 'x' } };
      expect(projectDial(withNotes, child)[0]).toMatchObject({ policy: 'allow', source: 'parent' });
      const withPost = { ...parent, [child]: { outbound: { post: 'never' } } } as typeof parent;
      expect(projectDial(withPost, child).map((r) => r.source)).toEqual(['parent', 'own', 'default']);
    });

    it('resets to the parent\'s value', () => {
      const own = { ...parent, [child]: { notes: 'x', outbound: { merge: 'never' } } } as typeof parent;
      expect(dialAfter(own, child, { merge: null }, 'merge')).toMatchObject({ policy: 'allow', from: '/r/mono' });
    });

    it('can stay Ask over the parent', () => {
      expect(dialAfter(parent, child, { merge: 'ask' }, 'merge')).toMatchObject({ policy: 'ask', source: 'own' });
    });
  });

  describe('all projects', () => {
    const defaults = { image: 'allow' } as const;

    it('resets a kind to Ask', () => {
      expect(allProjectsReset({ image: 'allow', merge: 'never' }, 'image')).toMatchObject({ policy: 'ask', source: 'default' });
    });

    it('applies where no project sets the kind, and names it', () => {
      const rows = projectDial({}, '/r/app', defaults);
      expect(rows[2]).toEqual({ kind: 'image', policy: 'allow', source: 'all', from: null });
      expect(projectDialSummary(rows, name)).toBe('Image uploads: Allow (from all projects)');
      expect(projectSetsDial(rows)).toBe(false);
      expect(allProjectsDial(defaults).map((r) => [r.policy, r.source])).toEqual([
        ['ask', 'default'],
        ['ask', 'default'],
        ['allow', 'all'],
      ]);
    });

    it('loses to a project\'s own Ask, and a reset returns to it', () => {
      const asks = { '/r/app': { outbound: { image: 'ask' } } } as Record<string, ProjectProfileSettings>;
      expect(projectDial(asks, '/r/app', defaults)[2]).toMatchObject({ policy: 'ask', source: 'own' });
      expect(dialAfter(asks, '/r/app', { image: null }, 'image', defaults)).toMatchObject({
        policy: 'allow',
        source: 'all',
      });
    });

    it('names each origin when kinds come from different places', () => {
      const rows = projectDial({ '/r/mono': { outbound: { merge: 'allow' } } }, '/r/mono/web', defaults);
      expect(projectDialSummary(rows, name)).toBe('Merges: Allow (from mono) · Image uploads: Allow (from all projects)');
    });
  });

  it('matches what core enforces after every patch', () => {
    const fixtures: Array<Record<string, ProjectProfileSettings>> = [
      {},
      { '/r/mono': { outbound: { merge: 'allow', post: 'never' } } },
      { '/r/mono': { outbound: { merge: 'allow' } }, '/r/mono/apps/web': { notes: 'x' } },
      { '/r/mono': { outbound: { image: 'never' } }, '/r/mono/apps/web': { outbound: { merge: 'never' } } },
      { '/r/mono': { outbound: { image: 'allow' } }, '/r/mono/apps/web': { outbound: { image: 'ask' } } },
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
              resolveOutboundPolicy(coreNext, undefined, path, kind).policy,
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
