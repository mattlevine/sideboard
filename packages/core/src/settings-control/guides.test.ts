import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(import.meta.dirname, '../../../..');
import { agentUnavailableMessage } from '../detect/detect.js';
import type { AppSettings } from '../store/app-settings.js';
import { setupGuideForAgent } from './agent-api.js';
import { checkSetupGuide, cloudSnapshot, findSetupGuide, sameResource, SETUP_GUIDES, type CloudSnapshot, type GuideContext } from './guides.js';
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
    expect(guide.steps.map((s) => s.id)).toEqual(['init', 'deploy', 'approve', 'copy-chats', 'workspace']);
    const commands = [...new Set(guide.steps.flatMap((s) => (s.action.kind === 'person' && s.action.command ? [s.action.command] : [])))];
    expect(commands).toEqual(['sideboard cloud init --name <name> --org <fly-org> --sprites-org <sprites-org>', 'sideboard cloud deploy --workspaces']);
    // The init line is the doc's, and every flag in it is one the CLI takes.
    expect(readFileSync(join(REPO, 'docs/cloud-preview.md'), 'utf8')).toContain(commands[0]);
    const cli = readFileSync(join(REPO, 'packages/cli/src/cloud-command.ts'), 'utf8');
    for (const flag of commands.join(' ').match(/--[a-z-]+/g) ?? []) expect(cli, flag).toMatch(new RegExp(`'${flag}[ ']`));
    expect(guide.steps.find((s) => s.id === 'deploy')?.how).toMatch(/human-only; agents cannot run it/);
    // Both agents run on the person's sign-in: the guide never asks for a model key (§22.8 D4).
    expect(guide.steps.map((s) => s.how).join(' ')).not.toMatch(/API_KEY/);
  });

  it('cloud preview: each step from the real state', async () => {
    const guide = findSetupGuide('cloud-preview')!;
    const fresh = await checkSetupGuide(guide, ctx());
    expect(fresh.steps.map((s) => s.status)).toEqual(['todo', 'todo', 'todo', 'todo', 'todo']);
    expect(fresh).toMatchObject({ next: 'init', done: 0, total: 4 });
    expect((await checkSetupGuide(guide, ctx({ cloud: () => cloud({ deployed: false }) }))).next).toBe('deploy');
    expect((await checkSetupGuide(guide, ctx({ cloud: () => cloud({ approved: false }) }))).next).toBe('approve');
    expect((await checkSetupGuide(guide, ctx({ cloud: () => cloud() }))).next).toBe('workspace');
    expect(await checkSetupGuide(guide, ctx({ cloud: () => cloud({ workspaces: 1 }) }))).toMatchObject({ next: null, done: 4 });
  });

  it('cloud preview: offers to copy chats, on the person’s card', async () => {
    const guide = findSetupGuide('cloud-preview')!;
    const step = (copying: boolean) => checkSetupGuide(guide, ctx({ cloud: () => cloud({ copying }) })).then((g) => g.steps.find((s) => s.id === 'copy-chats')!);
    expect(await step(false)).toMatchObject({ optional: true, status: 'todo', action: { kind: 'setting', changes: [{ key: 'cloud.copyChats', value: true }] } });
    expect((await step(false)).how).toMatch(/offer this.*When the person says yes, call set_setting/);
    expect((await step(true)).status).toBe('done');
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
