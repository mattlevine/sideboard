import { describe, expect, it } from 'vitest';
import { projectEnvPrefix as coreProjectEnvPrefix } from '../../../../../../packages/core/src/store/env-scope';
import {
  applyProjectProfilePatch,
  type ProjectProfileSettings,
} from '../../../../../../packages/core/src/store/project-profile';
import { resolveOutboundPolicy } from '../../../../../../packages/core/src/store/outbound-autonomy';
import {
  FOLLOW,
  allProjectsDial,
  allProjectsReset,
  choicePatch,
  dialChoice,
  followLabel,
  withDialPatch,
  dialAfter,
  envKeyStates,
  envPrefixSharers,
  isProjectPath,
  OUTBOUND_DIAL_KINDS,
  projectDial,
  projectDialSummary,
  projectEnvPrefix,
  projectSetsDial,
  samePath,
  settingsProjectPaths,
  withProjectPaths,
  type DialKind,
  type DialRow,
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

describe('projectDial', () => {
  const name = (key: string) => key.split('/').pop() ?? key;
  const rowOf = (rows: DialRow[], kind: DialKind) => rows.find((r) => r.kind === kind)!;

  it('reports the default when nothing is stored', () => {
    const rows = projectDial({}, '/r/app');
    expect(rows.every((r) => r.policy === 'ask' && r.source === 'default' && r.from === null)).toBe(true);
    expect(projectDialSummary(rows, name)).toBe('Autonomy: Ask first for all');
    expect(projectSetsDial(rows)).toBe(false);
  });

  it('marks this project\'s own choices, in dial order', () => {
    const rows = projectDial({ '/r/app': { outbound: { announce: 'never', comment: 'allow', merge: 'allow' } } }, '/r/app/');
    expect(rows.map((r) => [r.kind, r.policy, r.source])).toEqual([
      ['merge', 'allow', 'own'],
      ['announce', 'never', 'own'],
      ['comment', 'allow', 'own'],
      ['image', 'ask', 'default'],
    ]);
    expect(projectDialSummary(rows, name)).toBe(
      'Merges: Allow · Public posts (X): Never · PR, issue and ticket comments: Allow',
    );
    expect(projectSetsDial(rows)).toBe(true);
  });

  it('reads a stored post (before the split) as both public posts and comments', () => {
    const legacy = { '/r/app': { outbound: { post: 'never' } } } as unknown as Record<string, ProjectProfileSettings>;
    expect(projectDial(legacy, '/r/app').map((r) => [r.kind, r.policy])).toEqual([
      ['merge', 'ask'],
      ['announce', 'never'],
      ['comment', 'never'],
      ['image', 'ask'],
    ]);
    // Changing one leaves the other at the old value, and post is not written back.
    expect(withDialPatch(legacy, '/r/app', { comment: 'allow' })['/r/app']).toEqual({
      outbound: { announce: 'never', comment: 'allow' },
    });
  });

  describe('a repo nested inside another project', () => {
    const parent = { '/r/mono': { outbound: { merge: 'allow' } } } as Record<string, ProjectProfileSettings>;
    const child = '/r/mono/apps/web';

    it('follows the parent until it has a profile of its own (as before the all-projects default)', () => {
      const merge = rowOf(projectDial(parent, child), 'merge');
      expect(merge).toEqual({ kind: 'merge', policy: 'allow', source: 'parent', from: '/r/mono' });
      expect(projectDialSummary(projectDial(parent, child), name)).toBe('Merges: Allow (from mono)');
      const withNotes = { ...parent, [child]: { notes: 'x' } };
      expect(rowOf(projectDial(withNotes, child), 'merge')).toMatchObject({ policy: 'ask', source: 'default', from: null });
      const withPost = { ...parent, [child]: { outbound: { announce: 'never' } } } as typeof parent;
      expect(projectDial(withPost, child).map((r) => r.source)).toEqual(['default', 'own', 'default', 'default']);
      // Unset kinds then follow all projects, never the parent.
      expect(rowOf(projectDial(withNotes, child, { merge: 'never' }), 'merge')).toMatchObject({ policy: 'never', source: 'all' });
    });

    it('resets to the parent\'s value only when nothing else is stored here', () => {
      const own = { ...parent, [child]: { outbound: { merge: 'never' } } } as typeof parent;
      expect(dialAfter(own, child, { merge: null }, 'merge')).toMatchObject({ policy: 'allow', from: '/r/mono' });
      const ownWithNotes = { ...parent, [child]: { notes: 'x', outbound: { merge: 'never' } } } as typeof parent;
      expect(dialAfter(ownWithNotes, child, { merge: null }, 'merge')).toMatchObject({ policy: 'ask', source: 'default' });
    });

    it('can stay Ask over the parent', () => {
      expect(dialAfter(parent, child, { merge: 'ask' }, 'merge')).toMatchObject({ policy: 'ask', source: 'own' });
    });
  });

  describe('the select', () => {
    it('shows Follow while a project inherits, so picking the inherited value stores it', () => {
      const inherited = rowOf(projectDial({}, '/r/app'), 'image');
      expect(dialChoice(inherited, 'own')).toBe(FOLLOW);
      expect(followLabel(inherited, name)).toBe('Follow all projects (Ask first)');
      // Picking Ask first while it already shows the inherited Ask first saves an explicit Ask ...
      const patch = choicePatch('image', 'ask');
      expect(patch).toEqual({ image: 'ask' });
      const stored = withDialPatch({}, '/r/app', patch);
      expect(stored['/r/app']).toEqual({ outbound: { image: 'ask' } });
      // ... so an all-projects Allow added later does not flip it.
      const row = dialAfter(stored, '/r/app', {}, 'image', { image: 'allow' });
      expect(row).toMatchObject({ policy: 'ask', source: 'own' });
      expect(dialChoice(row, 'own')).toBe('ask');
      // Follow clears the choice again.
      expect(choicePatch('image', FOLLOW)).toEqual({ image: null });
      expect(dialAfter(stored, '/r/app', choicePatch('image', FOLLOW), 'image', { image: 'allow' })).toMatchObject({
        policy: 'allow',
        source: 'all',
      });
    });

    it('names the parent or all projects in Follow, and has no Follow for all projects', () => {
      const parentRow = rowOf(projectDial({ '/r/mono': { outbound: { merge: 'allow' } } }, '/r/mono/web'), 'merge');
      expect(followLabel(parentRow, name)).toBe('Follow mono (Allow)');
      expect(followLabel(rowOf(projectDial({}, '/r/app', { comment: 'never' }), 'comment'), name)).toBe('Follow all projects (Never)');
      const global = allProjectsDial({ image: 'allow' });
      expect(dialChoice(rowOf(global, 'image'), 'all')).toBe('allow');
      expect(global.filter((r) => r.kind !== 'image').every((r) => dialChoice(r, 'all') === 'ask')).toBe(true);
    });
  });

  describe('all projects', () => {
    const defaults = { image: 'allow' } as const;

    it('resets a kind to Ask', () => {
      expect(allProjectsReset({ image: 'allow', merge: 'never' }, 'image')).toMatchObject({ policy: 'ask', source: 'default' });
    });

    it('applies where no project sets the kind, and names it', () => {
      const rows = projectDial({}, '/r/app', defaults);
      expect(rowOf(rows, 'image')).toEqual({ kind: 'image', policy: 'allow', source: 'all', from: null });
      expect(projectDialSummary(rows, name)).toBe('Image uploads: Allow (from all projects)');
      expect(projectSetsDial(rows)).toBe(false);
      for (const row of allProjectsDial(defaults)) {
        expect([row.policy, row.source]).toEqual(row.kind === 'image' ? ['allow', 'all'] : ['ask', 'default']);
      }
    });

    it('loses to a project\'s own Ask, and a reset returns to it', () => {
      const asks = { '/r/app': { outbound: { image: 'ask' } } } as Record<string, ProjectProfileSettings>;
      expect(rowOf(projectDial(asks, '/r/app', defaults), 'image')).toMatchObject({ policy: 'ask', source: 'own' });
      expect(dialAfter(asks, '/r/app', { image: null }, 'image', defaults)).toMatchObject({
        policy: 'allow',
        source: 'all',
      });
    });

    it('names each origin when kinds come from different places', () => {
      const rows = projectDial({ '/r/mono': { outbound: { merge: 'allow' } } }, '/r/mono/web', defaults);
      // /r/mono/web has no profile, so merge comes from mono and image from all projects.
      expect(projectDialSummary(rows, name)).toBe('Merges: Allow (from mono) · Image uploads: Allow (from all projects)');
    });
  });

  it('matches what core enforces after every patch', () => {
    const fixtures: Array<Record<string, ProjectProfileSettings>> = [
      {},
      { '/r/mono': { outbound: { merge: 'allow', announce: 'never' } } },
      { '/r/mono': { outbound: { merge: 'allow' } }, '/r/mono/apps/web': { notes: 'x' } },
      { '/r/mono': { outbound: { image: 'never' } }, '/r/mono/apps/web': { outbound: { merge: 'never' } } },
      { '/r/mono': { outbound: { image: 'allow' } }, '/r/mono/apps/web': { outbound: { image: 'ask' } } },
      { '/r/mono/': { outbound: { comment: 'allow' } } },
      // A settings file from before announce and comment split `post`.
      { '/r/mono': { outbound: { post: 'never', comment: 'allow' } } } as unknown as Record<string, ProjectProfileSettings>,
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
