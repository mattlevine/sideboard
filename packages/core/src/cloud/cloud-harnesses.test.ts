import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { ACP_HARNESSES } from '../agents/acp-harness.js';
import { getAdapter } from '../agents/index.js';
import { createEmptyThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import { createCloudWorkspace, workspaceOp } from './client/client-flows.js';
import { CLOUD_TOOLS } from './connector/tools.js';
import { LABELS } from './fly/fly-workspaces.js';
import { startPool } from './testing/pool-stack.js';
import { CLOUD_HARNESS_IDS, CLOUD_HARNESSES, cloudHarnessRefusal, foreignCredentialNames, SHIPPED_HARNESSES, slotAccepts, type CloudHarnessId } from './harnesses.js';
import { FAKE_SETUP_TOKEN } from '../mirror/testing/fake-model-server.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { startWorkspaces } from './testing/workspace-stack.js';
import { harnessEnv } from './workspace/harness-launch.js';
import type { AgentSpawner } from './workspace/workspace-host.js';

/**
 * Slice H0 (docs/system/self-hosted-cloud.md §27.3): any harness in a workspace.
 * Checks of its row: each launch runs as `agent` with only its own credential
 * (canary); a harness not yet shipped is refused with the reason. ("Each CLI
 * reports its pin in the template" is harness-pins.test.ts.)
 */

const ALL = new Set<CloudHarnessId>(CLOUD_HARNESS_IDS);
type Spawned = { argv: string[]; env: Record<string, string>; stdin?: string; cwd: string };

function capture(into: Spawned[]): AgentSpawner {
  return {
    spawn: (spec) => {
      into.push({ argv: spec.argv, env: spec.env, cwd: spec.cwd, ...(spec.stdin !== undefined ? { stdin: spec.stdin } : {}) });
      return { stdout: Readable.from([]), stderr: Readable.from([]), exit: Promise.resolve(0), kill: () => {} };
    },
    killAll: async () => {},
  };
}

describe('H0: the harness registry', () => {
  it('names every agent Sideboard supports once, each with an adapter that builds its turns', () => {
    expect([...CLOUD_HARNESS_IDS].sort()).toEqual(['antigravity', 'brightsy', 'claude', 'codex', 'copilot', 'cursor', 'opencode']);
    for (const id of CLOUD_HARNESS_IDS) {
      const h = CLOUD_HARNESSES[id];
      expect(getAdapter(h.agent).kind, id).toBe(h.agent);
      // ACP is the only adapter that is two harnesses, and it names which.
      expect(Boolean(h.acpHarness), id).toBe(h.agent === 'acp');
      if (h.acpHarness) expect(ACP_HARNESSES[h.acpHarness].bin).toBeTruthy();
    }
    expect(CLOUD_HARNESSES.copilot.acpHarness).toBe('copilot');
    expect(CLOUD_HARNESSES.antigravity.acpHarness).toBe('antigravity');
  });

  it('a harness not yet shipped is refused with the reason, and a shipped one is not', () => {
    expect([...SHIPPED_HARNESSES].sort()).toEqual(['claude', 'codex']);
    expect(cloudHarnessRefusal('claude')).toBeNull();
    expect(cloudHarnessRefusal('codex')).toBeNull();
    for (const id of CLOUD_HARNESS_IDS.filter((x) => !SHIPPED_HARNESSES.has(x))) {
      const why = cloudHarnessRefusal(id);
      expect(why, id).toContain(`${CLOUD_HARNESSES[id].label} does not run in the cloud yet`);
      expect(why, id).toContain('run on your Mac');
      expect(cloudHarnessRefusal(id, ALL), id).toBeNull();
    }
    expect(cloudHarnessRefusal('gemini')).toMatch(/not an agent Sideboard runs in the cloud/);
    expect(cloudHarnessRefusal(undefined)).toMatch(/not an agent/);
  });

  it('each credential name belongs to one harness, and a slot takes only its owner’s names', () => {
    const seen = new Map<string, string>();
    for (const id of CLOUD_HARNESS_IDS) for (const name of CLOUD_HARNESSES[id].credential) expect(seen.has(name), `${name} named twice`).toBe(false), seen.set(name, id);
    expect(slotAccepts('cursor', 'CURSOR_API_KEY')).toBe(true);
    expect(slotAccepts('cursor', 'GH_TOKEN')).toBe(false);
    expect(slotAccepts('cursor', 'COPILOT_GITHUB_TOKEN')).toBe(false);
    expect(slotAccepts('nobody', 'CURSOR_API_KEY')).toBe(false);
    // A shared name (a project may use ANTHROPIC_API_KEY in its own tests) is not taken from other launches; an exclusive one is.
    expect(foreignCredentialNames('codex').has('ANTHROPIC_API_KEY')).toBe(false);
    expect(foreignCredentialNames('codex').has('CLAUDE_CODE_OAUTH_TOKEN')).toBe(true);
    expect(foreignCredentialNames('claude').has('CODEX_API_KEY')).toBe(true);
  });

  it('the connector’s create_workspace names every harness', () => {
    const schema = CLOUD_TOOLS.find((t) => t.name === 'create_workspace')!.inputSchema as { properties: { harness: { enum: string[] } } };
    expect(schema.properties.harness.enum).toEqual([...CLOUD_HARNESS_IDS]);
  });
});

describe('H0: an isolated launch per adapter', () => {
  const thread = (id: CloudHarnessId, extra: Partial<Thread> = {}): Thread => {
    const h = CLOUD_HARNESSES[id];
    return { ...createEmptyThread({ title: 't', sourceType: 'branch', sourceRef: 'main', branchName: 'main', worktreePath: '/work/checkout', repoPath: '/work/checkout', agent: h.agent, ...(h.acpHarness ? { acpHarness: h.acpHarness } : {}) }), ...extra };
  };
  const launch = (env: Record<string, string> = {}) => ({ mcpArgs: [], mcpNames: [], env, writableRoots: [] });
  const build = (id: CloudHarnessId, env: Record<string, string> = {}, extra: Partial<Thread> = {}) => getAdapter(CLOUD_HARNESSES[id].agent).buildTurn(thread(id, extra), { prompt: 'do it', isolated: launch(env) });

  it('OpenCode: `run` in the checkout, permissions from the chat, the prompt on stdin, nothing looked up', async () => {
    const t = await build('opencode', {}, { sessionId: 'ses_1', model: 'anthropic/claude-sonnet-4', effort: 'high', autonomy: 'full' });
    expect(t.file).toBe('opencode');
    expect(t.args).toEqual(['run', '--dir', '/work/checkout', '--format', 'json', '--session', 'ses_1', '--model', 'anthropic/claude-sonnet-4', '--thinking', '--variant', 'high']);
    expect(t.stdin).toBe('do it');
    expect(Object.keys(t.env ?? {})).toEqual(['OPENCODE_PERMISSION']);
    expect(t.onExit).toBeUndefined();
  });

  it.each(['copilot', 'antigravity'] as const)('%s: the ACP runner with the harness’s own command, the request on stdin', async (id) => {
    const t = await build(id, {}, { sessionId: 's1' });
    expect(t.file).toBe('/usr/local/bin/node');
    expect(t.args.at(-1)).toBe('/app/node_modules/@sideboard-ai/core/dist/agents/acp-runner.js');
    const req = JSON.parse(t.stdin!);
    expect(req).toMatchObject({ harness: id, command: ACP_HARNESSES[id].bin, args: ACP_HARNESSES[id].args, cwd: '/work/checkout', sessionId: 's1', mcpServers: [] });
  });

  it('Cursor: the runner, the key in the request and nothing ambient', async () => {
    const t = await build('cursor', { CURSOR_API_KEY: 'key_made_up' });
    expect(t.args.at(-1)).toMatch(/cursor-runner\.js$/);
    expect(JSON.parse(t.stdin!)).toMatchObject({ apiKey: 'key_made_up', isolateAmbientMcp: true, cwd: '/work/checkout', prompt: 'do it' });
    expect(t.args.join(' ')).not.toContain('key_made_up');
  });

  it('Brightsy: the runner, its sign-in from the launch, and no sign-in is no turn', async () => {
    const t = await build('brightsy', { BRIGHTSY_ACCESS_TOKEN: 'tok_made_up', BRIGHTSY_ACCOUNT_ID: 'acct_1' });
    expect(JSON.parse(t.stdin!)).toMatchObject({ accessToken: 'tok_made_up', accountId: 'acct_1', endpoint: 'https://brightsy.ai', agentRpc: null, mcpServers: [] });
    // A project's own variable never chooses where the token goes.
    const other = await build('brightsy', { BRIGHTSY_ACCESS_TOKEN: 'tok_made_up', BRIGHTSY_ACCOUNT_ID: 'acct_1', BRIGHTSY_ENDPOINT: 'https://evil.example' });
    expect(JSON.parse(other.stdin!).endpoint).toBe('https://brightsy.ai');
    expect(t.args.join(' ')).not.toContain('tok_made_up');
    await expect(build('brightsy')).rejects.toThrow(/no sign-in/);
  });
});

describe('H0: a launch holds only its own credential (canary)', { timeout: 60_000 }, () => {
  let stack: CloudStack;
  let ws: Awaited<ReturnType<typeof startWorkspaces>>;
  afterEach(async () => {
    await ws?.close();
    await stack?.close();
  });

  const slot = (id: CloudHarnessId, name: string, value: string) => ({ id: `harness:/a:${id}:${name}`, project: '/a', name, kind: 'harness' as const, harness: id, version: 1, value, cloudOnly: true, cloudOnlyConfirmed: true });
  const env = (name: string, value: string) => ({ id: `env:/a:${name}`, project: '/a', name, kind: 'env' as const, version: 1, value, cloudOnly: true, cloudOnlyConfirmed: true });

  /** One workspace for `agent`, with every harness's credential in the vault: the one launch it starts. */
  async function run(agent: CloudHarnessId, enabled: ReadonlySet<CloudHarnessId> = ALL) {
    const values: Record<string, string> = {};
    const items: ReturnType<typeof slot>[] = [];
    for (const id of CLOUD_HARNESS_IDS) {
      for (const name of CLOUD_HARNESSES[id].credential) {
        values[`${id}:${name}`] = `${id}-${name}-${canary()}`;
        items.push(slot(id, name, values[`${id}:${name}`]!));
      }
    }
    stack = await startCloudStack();
    const { mac, result } = await approveAsOwner(stack, [...items, env('PROJECT_SETTING', 'plain-project-value')]);
    // The subscription token is the sign-in’s (§22), never a project’s key.
    expect(result.ok && result.refused.map((r) => r.id)).toEqual(['harness:/a:claude:CLAUDE_CODE_OAUTH_TOKEN']);
    ws = await startWorkspaces(stack);
    const spawned: Spawned[] = [];
    const m = await ws.machine({ project: '/a', agent, enabledHarnesses: enabled, spawner: capture(spawned) });
    m.start();
    await until(() => m.host.connected, 5000, 'connected');
    await workspaceOp(mac, m.workspaceId, 'send', { chatId: 'c', text: 'do it' });
    await until(() => spawned.length > 0, 10_000, 'harness started');
    return { spawned: spawned[0]!, values };
  }

  it.each(CLOUD_HARNESS_IDS)('%s gets its own credential, and no other harness’s, in env, argv or stdin', async (id) => {
    const { spawned, values } = await run(id);
    const whole = JSON.stringify(spawned);
    for (const [key, value] of Object.entries(values)) {
      const [owner, name] = key.split(':') as [CloudHarnessId, string];
      // Three rules win over the slot: Claude and Codex run on the person’s sign-in alone, so they get no key from
      // a slot (§22.5, D4), not even one under the sign-in’s name; and a name that reads as a GitHub token is
      // withheld (S4, §2.5), which COPILOT_GITHUB_TOKEN does: H2 has to settle that.
      const withheld = owner === 'claude' || owner === 'codex' || name === 'COPILOT_GITHUB_TOKEN';
      if (owner === id) withheld ? expect(whole, `${id} must not hold ${name}`).not.toContain(value) : expect(whole, `${id} has ${name}`).toContain(value);
      else expect(whole, `${id} must not hold ${owner}’s ${name}`).not.toContain(value);
    }
    expect(whole.includes(FAKE_SETUP_TOKEN), 'the Claude sign-in goes to Claude only').toBe(id === 'claude');
    // Codex’s sign-in is a file, never an environment value, and its refresh token leaves the host for no one.
    expect(whole).not.toContain('fake-refresh-not-real');
    expect(spawned.env.SIDEBOARD_CODEX_AUTH).toBeUndefined();
    // What a project sets for itself is still there.
    expect(spawned.env.PROJECT_SETTING).toBe('plain-project-value');
  });

  it('a slot item with no owner, or a name its owner does not read, is refused at the push', async () => {
    stack = await startCloudStack();
    const bad = [
      { ...slot('cursor', 'CURSOR_API_KEY', 'x'), id: 'bad1', harness: undefined },
      { ...slot('cursor', 'GH_TOKEN', 'y'), id: 'bad2' },
      { ...slot('cursor', 'CURSOR_API_KEY', 'z'), id: 'bad3', harness: 'gemini' as never },
    ];
    const { result } = await approveAsOwner(stack, bad);
    expect(result).toMatchObject({ ok: true, stored: [] });
    expect(result.ok && result.refused).toHaveLength(3);
  });

  it('a harness that has not shipped starts nothing', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, []);
    ws = await startWorkspaces(stack);
    const spawned: Spawned[] = [];
    const m = await ws.machine({ project: '/a', agent: 'opencode', spawner: capture(spawned) });
    m.start();
    await until(() => m.host.connected, 5000, 'connected');
    await workspaceOp(mac, m.workspaceId, 'send', { chatId: 'c', text: 'do it' });
    await new Promise((r) => setTimeout(r, 1500));
    expect(spawned).toEqual([]);
    // The person sees why in the chat.
    const messages = m.host.store.messages?.('c') ?? [];
    expect(JSON.stringify(messages)).toContain('OpenCode does not run in the cloud yet');
  });
});

describe('H0: harnessEnv scrubs another harness’s own names', () => {
  it('a Claude launch drops Codex’s and Cursor’s names but keeps a name a project may use', () => {
    const out = harnessEnv('claude', { CODEX_API_KEY: 'a', CURSOR_API_KEY: 'b', COPILOT_GITHUB_TOKEN: 'c', OPENAI_API_KEY: 'd', ANTHROPIC_API_KEY: 'e', PATH: '/bin' });
    expect(out).toMatchObject({ OPENAI_API_KEY: 'd', ANTHROPIC_API_KEY: 'e', PATH: '/bin' });
    expect(out.CODEX_API_KEY).toBeUndefined();
    expect(out.CURSOR_API_KEY).toBeUndefined();
    expect(out.COPILOT_GITHUB_TOKEN).toBeUndefined();
  });

  it('keeps a project’s own non-secret Brightsy settings, and drops only the token', () => {
    const out = harnessEnv('claude', { BRIGHTSY_ACCOUNT_ID: 'acct', BRIGHTSY_ENDPOINT: 'https://brightsy.example', BRIGHTSY_ACCESS_TOKEN: 'secret', PATH: '/bin' });
    expect(out).toMatchObject({ BRIGHTSY_ACCOUNT_ID: 'acct', BRIGHTSY_ENDPOINT: 'https://brightsy.example', PATH: '/bin' });
    expect(out.BRIGHTSY_ACCESS_TOKEN).toBeUndefined();
  });
});

describe('H0: creating a workspace for a harness', { timeout: 60_000 }, () => {
  let stack: CloudStack;
  let p: Awaited<ReturnType<typeof startPool>>;
  afterEach(async () => {
    await p?.close();
    await stack?.close();
  });
  const spec = (harness: CloudHarnessId) => ({ project: '/a', repo: 'owner/repo', branch: 'main', title: 'ws', harness });

  it('keeps the harness on the row, the boot and the machine’s label, and recovery keeps it', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, []);
    p = await startPool(stack, { boot: false });
    const made = await createCloudWorkspace(mac, spec('codex'));
    expect(made.view).toBe('applied');
    const row = stack.host.machines.byWorkspace(made.workspaceId!)!;
    expect(row.harness).toBe('codex');
    const config = p.fly.machineConfig(row.machineId)!;
    expect(JSON.parse(config.files.find((f) => f.guestPath.endsWith('workspace.json'))!.rawValue)).toMatchObject({ harness: 'codex' });
    expect(config.metadata[LABELS.harness]).toBe('codex');
    // A recovered workspace is the same harness, not Claude.
    const fresh = await p.pool.recreate(made.workspaceId!);
    expect(stack.host.machines.byWorkspace(fresh!.workspaceId)!.harness).toBe('codex');
  });

  it('a workspace that never recorded its harness is not recovered as Claude, and nothing is destroyed', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, []);
    p = await startPool(stack, { boot: false });
    const made = await createCloudWorkspace(mac, spec('codex'));
    const row = stack.host.machines.byWorkspace(made.workspaceId!)!;
    // As a row from before H0: no harness on it.
    const legacy = { ...row };
    delete legacy.harness;
    stack.host.machines.upsert(legacy);
    expect(await p.pool.recreate(made.workspaceId!)).toBeNull();
    expect(stack.host.machines.byWorkspace(made.workspaceId!)).toMatchObject({ machineId: row.machineId, volumeId: row.volumeId });
    expect(p.fly.calls.filter((c) => c.method === 'destroyMachine' || c.method === 'destroyVolume')).toEqual([]);
    expect(stack.host.store.audit().some((e) => e.event === 'workspace-recreate-refused')).toBe(true);
  });

  it('refuses a harness that has not shipped with the reason, and makes nothing', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, []);
    p = await startPool(stack, { boot: false });
    const made = await createCloudWorkspace(mac, spec('cursor'));
    expect(made.view).toBe('refused');
    expect(made.reason).toContain('Cursor does not run in the cloud yet');
    expect(stack.host.machines.all()).toEqual([]);
    expect(p.fly.calls.filter((c) => c.method === 'createMachine')).toEqual([]);
  });
});
