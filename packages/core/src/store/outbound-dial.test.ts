/**
 * The autonomy dial's resolution: per project, a parent project, all projects
 * (`defaults.outbound`), and Ask; and `scripts/outbound-gate.mjs` resolving the
 * same way as core. The gates that act on it are in `outbound-autonomy.test.ts`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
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
    const saved = mod.updateProjectProfileSettings('/repo/app', { outbound: { post: 'never' } });
    expect(saved.projects['/repo/app']).toEqual({ outbound: { post: 'never' } });
    expect(mod.resolveProjectOutboundPolicy('post', '/repo/app')).toBe('never');
    expect(mod.resolveProjectOutboundPolicy('post', '/repo/app/sub')).toBe('never');
    expect(mod.resolveProjectOutboundPolicy('merge', '/repo/app')).toBe('ask');
    expect(mod.resolveProjectOutboundPolicy('post', '/repo/other')).toBe('ask');

    mod.updateProjectProfileSettings('/repo/app', { outbound: { post: 'allow' } });
    expect(mod.resolveProjectOutboundPolicy('post', '/repo/app')).toBe('allow');

    const reset = mod.updateProjectProfileSettings('/repo/app', { outbound: { post: null } });
    expect(reset.projects['/repo/app']).toBeUndefined();
    expect(mod.resolveProjectOutboundPolicy('post', '/repo/app')).toBe('ask');

    // A project stores Ask (it can hold under an Allow above); all projects drop it.
    // Unknown kinds and values are dropped.
    expect(normalizeOutboundPolicies({ post: 'ask', merge: 'allow', ship: 'allow', deploy: 'sometimes' })).toEqual({
      post: 'ask',
      merge: 'allow',
    });
    expect(normalizeOutboundPolicies({ post: 'ask' }, { dropAsk: true })).toBeUndefined();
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
    mod.updateProjectProfileSettings('/repo/mono', { outbound: { merge: 'allow', post: 'never' } });
    mod.updateProjectProfileSettings('/repo/mono/web', { notes: 'web', outbound: { image: 'never' } });
    expect(mod.resolveProjectOutboundPolicy('merge', '/repo/mono/web')).toBe('ask');
    expect(mod.resolveProjectOutboundPolicy('post', '/repo/mono/web')).toBe('ask');
    expect(mod.resolveProjectOutboundPolicy('image', '/repo/mono/web')).toBe('never');
    // A nested repo with no profile follows the parent.
    expect(mod.resolveProjectOutboundPolicy('merge', '/repo/mono/api')).toBe('allow');
    // Its unset kinds follow all projects only once the person sets that.
    mod.updateDefaultsSettings({ outbound: { post: 'allow' } });
    expect(mod.resolveProjectOutboundPolicy('post', '/repo/mono/web')).toBe('allow');
    expect(mod.resolveProjectOutboundPolicy('post', '/repo/mono/api')).toBe('never');
  });

  it('keeps notes and review label when the post setting changes', async () => {
    const mod = await import('./app-settings.js');
    mod.updateProjectProfileSettings('/repo/app', { notes: 'team context', reviewLabel: 'eng-review' });
    mod.updateProjectProfileSettings('/repo/app', { outbound: { post: 'allow' } });
    expect(mod.loadAppSettings().projects['/repo/app']).toEqual({
      notes: 'team context',
      reviewLabel: 'eng-review',
      outbound: { post: 'allow' },
    });
  });
});

describe('outbound-gate.mjs resolves the dial like core', () => {
  it('matches resolveOutboundPolicy for every project, parent, and all-projects mix', async () => {
    const gate = (await import(pathToFileURL(GATE_MJS).href)) as {
      outboundPolicyFrom: (settings: unknown, projectPath: string, kind: string) => string;
    };
    const projectFixtures: Array<Record<string, { notes?: string; outbound?: Record<string, string> }>> = [
      {},
      { '/r/mono': { outbound: { merge: 'allow', post: 'never' } } },
      { '/r/mono': { outbound: { image: 'allow' } }, '/r/mono/web': { outbound: { image: 'ask' } } },
      { '/r/mono': { outbound: { post: 'allow' } }, '/r/mono/web': { notes: 'x' } },
      { '/r/mono': { outbound: { deploy: 'never' } }, '/r/mono/web': { outbound: { merge: 'never' } }, '/r/mono/web/app': {} },
      { '/r/mono/': { outbound: { image: 'bogus' } } },
    ];
    const defaultFixtures = [undefined, { image: 'allow' }, { merge: 'never', post: 'allow', deploy: 'allow' }];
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
