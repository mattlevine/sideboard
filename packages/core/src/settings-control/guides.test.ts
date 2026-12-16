import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateMacCloudState } from '../cloud/mac-state.js';
import { defaultStackConfig, writeStackConfig } from '../cloud/stack-config.js';
import { agentUnavailableMessage } from '../detect/detect.js';
import type { AppSettings } from '../store/app-settings.js';
import { setupGuideForAgent } from './agent-api.js';
import { checkSetupGuide, cloudSnapshot, findSetupGuide, localModelKeyHint, sameResource, SETUP_GUIDES, type CloudSnapshot, type GuideContext } from './guides.js';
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

const cloud = (patch: Partial<CloudSnapshot> = {}): CloudSnapshot => ({
  configured: true,
  deployed: true,
  approved: true,
  locked: false,
  modelKeys: [],
  workspaces: 0,
  ...patch,
});

describe('setup guides', () => {
  it('every setting step names a writable setting; every person step links a pane', () => {
    for (const guide of SETUP_GUIDES) {
      for (const step of guide.steps) {
        expect(typeof step.check, `${guide.id}/${step.id}`).toBe('function');
        if (step.action.kind === 'setting') {
          for (const c of step.action.changes) expect(findSetting(c.key)?.writable, c.key).toBe(true);
        } else {
          expect(step.action.link).toMatch(/^sideboard:\/\/settings\//);
        }
      }
    }
  });

  it('cloud preview: the commands are the CLI’s, and the person runs them', () => {
    const guide = findSetupGuide('cloud-preview')!;
    expect(guide.source).toBe('docs/cloud-preview.md');
    const commands = guide.steps.flatMap((s) => (s.action.kind === 'person' && s.action.command ? [s.action.command] : []));
    expect(commands).toEqual(['sideboard cloud init --name <name> --org <fly-org>', 'sideboard cloud deploy --workspaces']);
    expect(JSON.stringify(guide)).not.toMatch(/sprites-org/);
    expect(guide.steps.find((s) => s.id === 'deploy')?.how).toMatch(/human-only; agents cannot run it/);
  });

  it('cloud preview: checks follow the real state, step by step', async () => {
    const guide = findSetupGuide('cloud-preview')!;
    const fresh = await checkSetupGuide(guide, ctx());
    expect(fresh.steps.map((s) => s.status)).toEqual(['todo', 'todo', 'todo', 'todo', 'todo', 'todo']);
    expect(fresh).toMatchObject({ next: 'switch', done: 0, total: 6 });
    const on = settings({ advanced: { cloudWorkspacesPreview: true } });
    expect((await checkSetupGuide(guide, ctx({ settings: () => on }))).next).toBe('init');
    expect((await checkSetupGuide(guide, ctx({ settings: () => on, cloud: () => cloud({ deployed: false }) }))).next).toBe('deploy');
    const noKey = await checkSetupGuide(guide, ctx({ settings: () => on, cloud: () => cloud() }));
    expect(noKey.next).toBe('key');
    const keyed = await checkSetupGuide(
      guide,
      ctx({ settings: () => on, cloud: () => cloud({ modelKeys: [{ key: 'ANTHROPIC_API_KEY', where: 'connector' }] }) }),
    );
    expect(keyed.steps.find((s) => s.id === 'key')).toMatchObject({ status: 'done', detail: 'ANTHROPIC_API_KEY (Sprites Connector). Values not shown.' });
    expect(keyed.next).toBe('workspace');
    const locked = await checkSetupGuide(
      guide,
      ctx({ settings: () => on, cloud: () => cloud({ locked: true, modelKeys: [{ key: 'ANTHROPIC_API_KEY', where: 'connector' }] }) }),
    );
    expect(locked.steps.find((s) => s.id === 'key')?.status).toBe('todo');
  });

  it('the key step says where the person is, by key name and scope only', () => {
    const withEnv = (environment: Record<string, string>, owners?: AppSettings['environmentOwners']) => ({
      ...settings(),
      environment,
      ...(owners ? { environmentOwners: owners } : {}),
    });
    const secret = 'sk-ant-SECRET';
    expect(localModelKeyHint(withEnv({}))).toMatch(/^No cloud key yet/);
    const account = localModelKeyHint(withEnv({ ANTHROPIC_API_KEY: secret }));
    expect(account).toMatch(/^ANTHROPIC_API_KEY is in Settings → Environment for all projects/);
    expect(localModelKeyHint(withEnv({ SIDEBOARD_ANTHROPIC_API_KEY: secret }))).toMatch(/project-scoped key \(SIDEBOARD_ANTHROPIC_API_KEY\)/);
    expect(localModelKeyHint(withEnv({ ANTHROPIC_API_KEY: secret }, { ANTHROPIC_API_KEY: '/repo' as never }))).toMatch(/project-scoped/);
    for (const text of [account]) expect(text).not.toContain(secret);
  });

  describe('which cloud keys count', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'sb-guide-cloud-'));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('Machines stack: only a cloud-only model key whose pushed version was not revoked', () => {
      writeStackConfig(defaultStackConfig({ name: 'demo', release: '0.1.0', org: 'acme', provider: 'machines' }), dir);
      updateMacCloudState(
        (s) => ({
          ...s,
          stack: {
            pushed: {
              'env::GITHUB_TOKEN': { version: 1, revision: 'r', cloudOnly: true },
              'env::OPENAI_API_KEY': { version: 2, revision: 'r', cloudOnly: false },
              'env::ANTHROPIC_API_KEY': { version: 3, revision: 'r', cloudOnly: true },
            },
          },
        }),
        dir,
      );
      expect(cloudSnapshot(dir)?.modelKeys).toEqual([{ key: 'ANTHROPIC_API_KEY', where: 'vault' }]);
      updateMacCloudState(
        (s) => ({ ...s, client: { ...s.client, log: [{ kind: 'revoke-secret', target: { secret: 'env::ANTHROPIC_API_KEY', version: 3 } }] as never } }),
        dir,
      );
      expect(cloudSnapshot(dir)?.modelKeys).toEqual([]);
    });

    it('Sprites stack: a recorded model Connector, until Lock', () => {
      writeStackConfig(defaultStackConfig({ name: 'demo', release: '0.1.0', org: 'acme', provider: 'sprites', spritesOrg: 'acme' }), dir);
      updateMacCloudState(
        (s) => ({ ...s, stack: { sprites: { connectors: { '': [{ kind: 'anthropic', id: 'c1', key: 'ANTHROPIC_API_KEY', revision: 'r' }] } } } }),
        dir,
      );
      expect(cloudSnapshot(dir)).toMatchObject({ locked: false, modelKeys: [{ key: 'ANTHROPIC_API_KEY', where: 'connector' }] });
      updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), sprites: { ...(s.stack?.sprites as object), lockedAt: 1 } } }), dir);
      expect(cloudSnapshot(dir)).toMatchObject({ locked: true, modelKeys: [] });
    });
  });

  it('assistant connector: reachability is probed, and only a grant for this address counts', async () => {
    const guide = findSetupGuide('ai-assistant')!;
    const probed: string[] = [];
    const on = settings({ integrations: { mcpHttpEnabled: true, mcpEdgeEnabled: true } });
    const url = 'https://m-abc.example.test/mcp';
    const listening = { at: '2026-12-16T00:00:00Z', state: 'listening' as const, mcpUrl: 'http://127.0.0.1:38480/mcp', edge: { state: 'connected', url } };
    const down = await checkSetupGuide(guide, ctx({ settings: () => on, connector: () => listening, reachable: async (u) => (probed.push(u), false) }));
    expect(probed).toEqual([url]);
    expect(down.next).toBe('reachable');
    const otherAddress = await checkSetupGuide(
      guide,
      ctx({
        settings: () => on,
        connector: () => listening,
        reachable: async () => true,
        connectorGrants: () => [
          { clientName: 'Claude', resource: 'http://127.0.0.1:38480/mcp' },
          { clientName: 'Old', resource: 'https://m-old.example.test/mcp' },
        ],
      }),
    );
    expect(otherAddress.next).toBe('claude-ai');
    const up = await checkSetupGuide(
      guide,
      ctx({ settings: () => on, connector: () => listening, reachable: async () => true, connectorGrants: () => [{ clientName: 'Claude', resource: `${url}/` }] }),
    );
    expect(up.next).toBeNull();
    expect(up.steps.find((s) => s.id === 'claude-ai')?.detail).toBe(`Approved for ${url}: Claude.`);
    expect(up.steps.find((s) => s.id === 'cloud-host')).toMatchObject({ optional: true, status: 'todo' });
    expect(sameResource('HTTPS://M-abc.example.test/mcp/', url)).toBe(true);
  });

  it('agents: a stored choice finishes a step; signed out reads differently from not installed', async () => {
    const guide = findSetupGuide('agents')!;
    const implicit = await checkSetupGuide(guide, ctx({ agent: async () => ({ installed: true, authenticated: true }) }));
    expect(implicit.steps.map((s) => [s.id, s.status])).toEqual([
      ['default-agent', 'todo'],
      ['agent-ready', 'done'],
      ['permissions', 'todo'],
      ['context', 'todo'],
    ]);
    const chosen = await checkSetupGuide(
      guide,
      ctx({ settings: () => settings({ defaults: { agent: 'claude', autonomy: 'full' } }), agent: async () => ({ installed: true, authenticated: false }) }),
    );
    expect(chosen.steps[0]).toMatchObject({ status: 'done', detail: 'Default agent: claude.' });
    expect(chosen.steps[1]!.detail).toMatch(/installed but signed out/);
    const missing = await checkSetupGuide(guide, ctx({ agent: async () => ({ installed: false, authenticated: false }) }));
    expect(missing.steps[1]!.detail).toMatch(/not installed/);
    expect(agentUnavailableMessage('codex', { installed: true, authenticated: false })).toBe('codex is installed but signed out');
    expect(agentUnavailableMessage('codex', { installed: false, authenticated: false })).toBe('codex is not installed');
    const timeout = await checkSetupGuide(guide, ctx({ agent: async () => Promise.reject(new Error('codex detect timed out after 8s')) }));
    expect(timeout.steps[1]).toMatchObject({ status: 'todo', detail: 'Check failed: codex detect timed out after 8s' });
  });

  it('lists guides without an id and refuses an unknown one', async () => {
    const list = await setupGuideForAgent({});
    expect('guides' in list && list.guides.map((g) => g.id)).toEqual(['cloud-preview', 'ai-assistant', 'agents']);
    expect(await setupGuideForAgent({ id: 'nope' })).toEqual({ error: expect.stringMatching(/No guide nope/) });
  });
});
