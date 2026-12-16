import { describe, expect, it } from 'vitest';
import type { AppSettings } from '../store/app-settings.js';
import { setupGuideForAgent } from './agent-api.js';
import { checkSetupGuide, findSetupGuide, SETUP_GUIDES, type GuideContext } from './guides.js';
import { findSetting } from './registry.js';

function settings(patch: { advanced?: AppSettings['advanced']; integrations?: AppSettings['integrations']; defaults?: AppSettings['defaults'] } = {}): AppSettings {
  return {
    environment: {},
    claude: {},
    codex: {},
    opencode: {},
    brightsy: {},
    integrations: patch.integrations ?? {},
    defaults: patch.defaults ?? {},
    projects: {},
    advanced: patch.advanced ?? {},
    accounts: { claude: [], codex: [] } as unknown as AppSettings['accounts'],
  };
}

function ctx(over: Partial<GuideContext> = {}): GuideContext {
  return {
    settings: () => settings(),
    cloud: () => null,
    connector: () => null,
    connectorGrants: () => [],
    agent: async () => ({ installed: false, authenticated: false }),
    reachable: async () => false,
    ...over,
  };
}

describe('setup guides', () => {
  it('every setting step names an allowlisted setting and every step has a check and a way to do it', () => {
    for (const guide of SETUP_GUIDES) {
      for (const step of guide.steps) {
        expect(typeof step.check, `${guide.id}/${step.id}`).toBe('function');
        if (step.action.kind === 'setting') {
          for (const c of step.action.changes) expect(findSetting(c.key), c.key).toBeDefined();
        } else if (step.action.kind === 'person') {
          expect(step.action.link).toMatch(/^sideboard:\/\/settings\//);
        } else {
          expect(step.action.consent).toMatch(/Fly/);
        }
      }
    }
  });

  it('cloud preview: checks follow the real state, step by step', async () => {
    const guide = findSetupGuide('cloud-preview')!;
    expect(guide.source).toBe('docs/cloud-preview.md');

    const fresh = await checkSetupGuide(guide, ctx());
    expect(fresh.steps.map((s) => s.status)).toEqual(['todo', 'todo', 'todo', 'todo', 'todo']);
    expect(fresh.next).toBe('switch');
    expect(fresh).toMatchObject({ done: 0, total: 5 });

    const on = ctx({ settings: () => settings({ advanced: { cloudWorkspacesPreview: true } }) });
    expect((await checkSetupGuide(guide, on)).next).toBe('deploy');

    const deployed = ctx({
      settings: () => settings({ advanced: { cloudWorkspacesPreview: true } }),
      cloud: () => ({ deployed: true, approved: true, secretsInCloud: 1, workspaces: 0 }),
    });
    const almost = await checkSetupGuide(guide, deployed);
    expect(almost.next).toBe('workspace');
    expect(almost.steps.find((s) => s.id === 'key')?.detail).toBe('1 secret in the cloud (values not shown).');

    const all = await checkSetupGuide(
      guide,
      ctx({
        settings: () => settings({ advanced: { cloudWorkspacesPreview: true } }),
        cloud: () => ({ deployed: true, approved: true, secretsInCloud: 2, workspaces: 1 }),
      }),
    );
    expect(all).toMatchObject({ next: null, done: 5, total: 5 });
  });

  it('assistant connector: reachability is probed, not assumed', async () => {
    const guide = findSetupGuide('ai-assistant')!;
    const probed: string[] = [];
    const on = settings({ integrations: { mcpHttpEnabled: true, mcpEdgeEnabled: true } });
    const listening = {
      at: '2026-12-16T00:00:00Z',
      state: 'listening' as const,
      mcpUrl: 'http://127.0.0.1:38480/mcp',
      edge: { state: 'connected', url: 'https://m-abc.example.test/mcp' },
    };
    const down = await checkSetupGuide(
      guide,
      ctx({ settings: () => on, connector: () => listening, reachable: async (u) => (probed.push(u), false) }),
    );
    expect(probed).toEqual(['https://m-abc.example.test/mcp']);
    expect(down.next).toBe('reachable');
    expect(down.steps.find((s) => s.id === 'reachable')?.detail).toMatch(/did not answer/);

    const up = await checkSetupGuide(
      guide,
      ctx({ settings: () => on, connector: () => listening, reachable: async () => true, connectorGrants: () => ['Claude', 'Claude'] }),
    );
    expect(up.next).toBeNull();
    expect(up.steps.find((s) => s.id === 'claude-ai')?.detail).toBe('Approved: Claude.');
    // The cloud-host step is optional and does not hold the guide open.
    expect(up.steps.find((s) => s.id === 'cloud-host')).toMatchObject({ optional: true, status: 'todo' });
  });

  it('agents: a check that throws reports todo with its message', async () => {
    const guide = findSetupGuide('agents')!;
    const out = await checkSetupGuide(
      guide,
      ctx({
        settings: () => settings({ defaults: { agent: 'codex' } }),
        agent: async () => {
          throw new Error('codex timed out');
        },
      }),
    );
    expect(out.steps[0]).toMatchObject({ status: 'done', detail: 'Default agent: codex.' });
    expect(out.steps[1]).toMatchObject({ status: 'todo', detail: 'Check failed: codex timed out' });
  });

  it('lists guides without an id and refuses an unknown one', async () => {
    const list = await setupGuideForAgent({});
    expect('guides' in list && list.guides.map((g) => g.id)).toEqual(['cloud-preview', 'ai-assistant', 'agents']);
    expect(await setupGuideForAgent({ id: 'nope' })).toEqual({ error: expect.stringMatching(/No guide nope/) });
  });
});
