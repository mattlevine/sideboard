/**
 * The autonomy dial's resolution: per project, a parent project, all projects
 * (`defaults.outbound`), and Ask; and `scripts/outbound-gate.mjs` resolving the
 * same way as core. The gates that act on it are in `outbound-autonomy.test.ts`.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OUTBOUND_POLICY,
  OUTBOUND_KINDS,
  normalizeOutboundPolicies,
  resolveOutboundPolicy,
  strictestOutboundPolicy,
  type OutboundPolicies,
} from './outbound-autonomy.js';

const GATE_MJS = resolve(__dirname, '../../../../scripts/outbound-gate.mjs');

describe('outbound autonomy setting', () => {
  const prevHome = process.env.HOME;
  const prevAppData = process.env.SIDEBOARD_APP_DATA;
  let home = '';

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'sb-outbound-'));
    process.env.HOME = home;
    process.env.SIDEBOARD_APP_DATA = join(home, 'app');
  });

  afterEach(() => {
    process.env.HOME = prevHome;
    if (prevAppData == null) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevAppData;
    rmSync(home, { recursive: true, force: true });
    vi.resetModules();
  });

  it('asks for every kind by default', async () => {
    const mod = await import('./app-settings.js');
    expect(DEFAULT_OUTBOUND_POLICY).toBe('ask');
    for (const kind of OUTBOUND_KINDS) {
      expect(mod.resolveProjectOutboundPolicy(kind, '/repo/app')).toBe('ask');
      expect(mod.resolveProjectOutboundPolicy(kind, null)).toBe('ask');
    }
  });

  it('stores a project choice, matches worktrees under it, and resets with null', async () => {
    const mod = await import('./app-settings.js');
    const saved = mod.updateProjectProfileSettings('/repo/app', { outbound: { announce: 'never' } });
    expect(saved.projects['/repo/app']).toEqual({ outbound: { announce: 'never' } });
    expect(mod.resolveProjectOutboundPolicy('announce', '/repo/app')).toBe('never');
    expect(mod.resolveProjectOutboundPolicy('announce', '/repo/app/sub')).toBe('never');
    expect(mod.resolveProjectOutboundPolicy('comment', '/repo/app')).toBe('ask');
    expect(mod.resolveProjectOutboundPolicy('merge', '/repo/app')).toBe('ask');
    expect(mod.resolveProjectOutboundPolicy('announce', '/repo/other')).toBe('ask');

    mod.updateProjectProfileSettings('/repo/app', { outbound: { announce: 'allow' } });
    expect(mod.resolveProjectOutboundPolicy('announce', '/repo/app')).toBe('allow');

    const reset = mod.updateProjectProfileSettings('/repo/app', { outbound: { announce: null } });
    expect(reset.projects['/repo/app']).toBeUndefined();
    expect(mod.resolveProjectOutboundPolicy('announce', '/repo/app')).toBe('ask');

    // A project stores Ask (it can hold under an Allow above); all projects drop it.
    // Unknown kinds and values are dropped.
    expect(normalizeOutboundPolicies({ comment: 'ask', merge: 'allow', ship: 'allow', deploy: 'sometimes' })).toEqual({
      comment: 'ask',
      merge: 'allow',
    });
    expect(normalizeOutboundPolicies({ comment: 'ask' }, { dropAsk: true })).toBeUndefined();
  });

  it('applies the all-projects default where no project sets the kind', async () => {
    const mod = await import('./app-settings.js');
    const saved = mod.updateDefaultsSettings({ outbound: { image: 'allow' } });
    expect(saved.defaults.outbound).toEqual({ image: 'allow' });
    expect(mod.resolveProjectOutboundPolicy('image', '/repo/app')).toBe('allow');
    expect(mod.resolveProjectOutboundPolicy('image', null)).toBe('allow');
    expect(mod.resolveProjectOutboundPolicy('merge', '/repo/app')).toBe('ask');

    // A project's own Ask holds under the global Allow; a reset returns to it.
    mod.updateProjectProfileSettings('/repo/app', { outbound: { image: 'ask' } });
    expect(mod.loadAppSettings().projects['/repo/app']).toEqual({ outbound: { image: 'ask' } });
    expect(mod.resolveProjectOutboundPolicy('image', '/repo/app')).toBe('ask');
    expect(mod.resolveProjectOutboundPolicy('image', '/repo/other')).toBe('allow');
    mod.updateProjectProfileSettings('/repo/app', { outbound: { image: null } });
    expect(mod.resolveProjectOutboundPolicy('image', '/repo/app')).toBe('allow');

    // Ask for all projects is the fallback: not written, same as a reset.
    expect(mod.updateDefaultsSettings({ outbound: { image: 'ask' } }).defaults.outbound).toBeUndefined();
    expect(mod.resolveProjectOutboundPolicy('image', '/repo/app')).toBe('ask');
  });

  it('a nested repo follows its parent only while it has no profile of its own (nothing widens on upgrade)', async () => {
    // Settings written before the all-projects default: the parent allows merges,
    // the nested repo has a profile of its own (notes) and so asked.
    const mod = await import('./app-settings.js');
    mod.updateProjectProfileSettings('/repo/mono', { outbound: { merge: 'allow', announce: 'never' } });
    mod.updateProjectProfileSettings('/repo/mono/web', { notes: 'web', outbound: { image: 'never' } });
    expect(mod.resolveProjectOutboundPolicy('merge', '/repo/mono/web')).toBe('ask');
    expect(mod.resolveProjectOutboundPolicy('announce', '/repo/mono/web')).toBe('ask');
    expect(mod.resolveProjectOutboundPolicy('image', '/repo/mono/web')).toBe('never');
    // A nested repo with no profile follows the parent.
    expect(mod.resolveProjectOutboundPolicy('merge', '/repo/mono/api')).toBe('allow');
    // Its unset kinds follow all projects only once the person sets that.
    mod.updateDefaultsSettings({ outbound: { announce: 'allow' } });
    expect(mod.resolveProjectOutboundPolicy('announce', '/repo/mono/web')).toBe('allow');
    expect(mod.resolveProjectOutboundPolicy('announce', '/repo/mono/api')).toBe('never');
  });

  it('keeps notes and review label when a dial setting changes', async () => {
    const mod = await import('./app-settings.js');
    mod.updateProjectProfileSettings('/repo/app', { notes: 'team context', reviewLabel: 'eng-review' });
    mod.updateProjectProfileSettings('/repo/app', { outbound: { comment: 'allow' } });
    expect(mod.loadAppSettings().projects['/repo/app']).toEqual({
      notes: 'team context',
      reviewLabel: 'eng-review',
      outbound: { comment: 'allow' },
    });
  });

  const writeSettings = (value: unknown) => {
    mkdirSync(join(home, 'app'), { recursive: true });
    writeFileSync(join(home, 'app', 'settings.json'), JSON.stringify(value));
  };
  const onDisk = () => JSON.parse(readFileSync(join(home, 'app', 'settings.json'), 'utf8'));

  it.each(['ask', 'allow', 'never'] as const)('an old file with post %s reads as both kinds, for a project and all projects', async (post) => {
    writeSettings({
      projects: { '/repo/app': { outbound: { post } } },
      defaults: { outbound: { post, merge: 'allow' } },
    });
    const mod = await import('./app-settings.js');
    for (const kind of ['announce', 'comment'] as const) {
      expect(mod.resolveProjectOutboundPolicy(kind, '/repo/app')).toBe(post);
      expect(mod.resolveProjectOutboundPolicy(kind, '/repo/other')).toBe(post);
    }
    const loaded = mod.loadAppSettings();
    expect(loaded.projects['/repo/app']?.outbound).toEqual({ announce: post, comment: post });
    // All projects drops Ask (the fallback), as it always has.
    expect(loaded.defaults.outbound).toEqual(post === 'ask' ? { merge: 'allow' } : { merge: 'allow', announce: post, comment: post });
  });

  it('the next save writes the new kinds, plus post as the strictest of the two; one kind changes without loosening the other', async () => {
    writeSettings({ projects: { '/repo/app': { outbound: { post: 'never' } } }, defaults: { outbound: { post: 'never' } } });
    const mod = await import('./app-settings.js');
    mod.updateProjectProfileSettings('/repo/app', { outbound: { comment: 'allow' } });
    mod.updateDefaultsSettings({ outbound: { announce: null } });
    const saved = onDisk();
    expect(saved.projects['/repo/app']).toEqual({ outbound: { announce: 'never', comment: 'allow', post: 'never' } });
    expect(saved.defaults.outbound).toEqual({ comment: 'never', post: 'never' });
    expect(mod.resolveProjectOutboundPolicy('announce', '/repo/app')).toBe('never');
    expect(mod.resolveProjectOutboundPolicy('comment', '/repo/app')).toBe('allow');
    // In memory, post is gone; it lives only in the file.
    expect(mod.loadAppSettings().projects['/repo/app']?.outbound).toEqual({ announce: 'never', comment: 'allow' });
  });

  it('post beside a split kind is the written-back copy: it never fills the other kind', () => {
    // Only post: a file from before the split.
    expect(normalizeOutboundPolicies({ post: 'never' })).toEqual({ announce: 'never', comment: 'never' });
    // post beside announce: comment was unset and stays unset (it follows all projects).
    expect(normalizeOutboundPolicies({ post: 'never', announce: 'never' })).toEqual({ announce: 'never' });
    expect(normalizeOutboundPolicies({ post: 'never', comment: 'bogus' })).toEqual({ announce: 'never', comment: 'never' });
    expect(resolveOutboundPolicy({ '/r': { outbound: { post: 'never' } as OutboundPolicies } }, undefined, '/r', 'comment').policy).toBe('never');
    expect(resolveOutboundPolicy({}, { post: 'allow' } as OutboundPolicies, '/r', 'announce')).toMatchObject({ policy: 'allow', source: 'all' });
    // post never governed merges or images.
    expect(resolveOutboundPolicy({ '/r': { outbound: { post: 'allow' } as OutboundPolicies } }, undefined, '/r', 'merge').policy).toBe('ask');
  });

  it('a checkout from before the split, reading the saved file, is never looser than announce or comment', async () => {
    const mod = await import('./app-settings.js');
    const rank = { allow: 0, ask: 1, never: 2 } as const;
    const policies = [null, 'ask', 'allow', 'never'] as const;
    const paths = ['/repo/mono', '/repo/mono/web', '/repo/mono/api', '/repo/other'];
    for (const globalAnnounce of policies) {
      for (const globalComment of policies) {
        for (const announce of policies) {
          for (const comment of policies) {
            mod.updateDefaultsSettings({ outbound: { announce: globalAnnounce, comment: globalComment } });
            mod.updateProjectProfileSettings('/repo/mono', { outbound: { announce, comment } });
            // A nested repo with a profile of its own (notes only), and one without.
            mod.updateProjectProfileSettings('/repo/mono/web', { notes: 'web' });
            const file = onDisk();
            for (const path of paths) {
              const old = preSplitPolicyFrom(file, path, 'post');
              for (const kind of ['announce', 'comment'] as const) {
                const now = mod.resolveProjectOutboundPolicy(kind, path);
                expect(rank[old], `${JSON.stringify(file.projects)} ${JSON.stringify(file.defaults)} ${path} ${kind}`).toBeGreaterThanOrEqual(rank[now]);
              }
            }
          }
        }
      }
    }
  });
});

/**
 * `outboundPolicyFrom` from `scripts/outbound-gate.mjs` before the split
 * (v0.1.389), frozen: what an older checkout's `post.mjs` runs against the
 * shared settings file.
 */
function preSplitPolicyFrom(settings: any, projectPath: string, kind: string): 'ask' | 'allow' | 'never' {
  const POLICIES = new Set(['ask', 'allow', 'never']);
  const trimSlash = (path: unknown) => String(path ?? '').trim().replace(/\/+$/, '');
  const projects = settings?.projects && typeof settings.projects === 'object' ? settings.projects : {};
  const want = trimSlash(projectPath);
  let best: string | null = null;
  let bestLen = 0;
  for (const key of want ? Object.keys(projects) : []) {
    const stored = trimSlash(key);
    if (stored && (stored === want || want.startsWith(`${stored}/`)) && stored.length > bestLen) {
      best = key;
      bestLen = stored.length;
    }
  }
  const own = best ? projects[best]?.outbound?.[kind] : null;
  if (POLICIES.has(own)) return own;
  const global = settings?.defaults?.outbound?.[kind];
  return POLICIES.has(global) ? global : 'ask';
}

describe('outbound-gate.mjs resolves the dial like core', () => {
  it('matches resolveOutboundPolicy for every project, parent, and all-projects mix', async () => {
    const gate = (await import(pathToFileURL(GATE_MJS).href)) as {
      outboundPolicyFrom: (settings: unknown, projectPath: string, kind: string) => string;
    };
    const projectFixtures: Array<Record<string, { notes?: string; outbound?: Record<string, string> }>> = [
      {},
      { '/r/mono': { outbound: { merge: 'allow', announce: 'never' } } },
      { '/r/mono': { outbound: { image: 'allow' } }, '/r/mono/web': { outbound: { image: 'ask' } } },
      { '/r/mono': { outbound: { comment: 'allow' } }, '/r/mono/web': { notes: 'x' } },
      // Settings from before the split: post alone, and post beside a kind set on its own.
      { '/r/mono': { outbound: { post: 'never' } }, '/r/mono/web': { outbound: { post: 'allow', comment: 'ask' } } },
      { '/r/mono': { outbound: { deploy: 'never' } }, '/r/mono/web': { outbound: { merge: 'never' } }, '/r/mono/web/app': {} },
      { '/r/mono/': { outbound: { image: 'bogus' } } },
    ];
    const defaultFixtures = [
      undefined,
      { image: 'allow' },
      { merge: 'never', announce: 'allow', deploy: 'allow' },
      { post: 'allow', comment: 'never' },
    ];
    const paths = ['/r/mono', '/r/mono/', '/r/mono/web', '/r/mono/web/app', '/r/monorepo', '/r/other', ''];
    for (const projects of projectFixtures) {
      for (const outbound of defaultFixtures) {
        for (const path of paths) {
          for (const kind of OUTBOUND_KINDS) {
            const settings = { projects, defaults: outbound ? { outbound } : {} };
            const core = resolveOutboundPolicy(
              projects as Record<string, { outbound?: OutboundPolicies }>,
              outbound as OutboundPolicies | undefined,
              path,
              kind,
            ).policy;
            expect(gate.outboundPolicyFrom(settings, path, kind), `${JSON.stringify(settings)} ${path} ${kind}`).toBe(core);
          }
        }
      }
    }
  });
});

describe('strictestOutboundPolicy', () => {
  it('never wins, then ask; allow only when every setting allows', () => {
    expect(strictestOutboundPolicy(['allow', 'never'])).toBe('never');
    expect(strictestOutboundPolicy(['allow', 'ask'])).toBe('ask');
    expect(strictestOutboundPolicy(['allow', 'allow'])).toBe('allow');
    expect(strictestOutboundPolicy([])).toBe('ask');
  });
});
