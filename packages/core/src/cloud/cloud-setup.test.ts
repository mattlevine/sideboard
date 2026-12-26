import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { workspaceOp } from './client/client-flows.js';
import { HostWorkspaces } from './host/host-workspaces.js';
import { MacCloudRepo, openNotes } from './mac-repo.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { startWorkspaces, type TestMachine } from './testing/workspace-stack.js';
import { DirectSpawner, type AgentSpawner, type AgentSpawnSpec } from './workspace/workspace-host.js';

/**
 * C5 (docs/system/self-hosted-cloud.md §25.4, §25.9): a cloud workspace runs
 * the repo's setup once, run scripts stay on their side, and a note for the Mac
 * waits for its person. A real relay, cloud host and workspace host; setup runs
 * for real, and "claude" is a stand-in that calls the turn's MCP server.
 */

/** Made up. Nothing here may see it. */
const TOKEN = 'ghp_MARKER0123456789abcdef0123456789';

const SETTINGS = `
[scripts]
setup = "echo mac >> setup-runs.txt"
setup_cloud = "echo linux >> setup-runs.txt; env > setup-env.txt; echo installing"

[scripts.run.test]
command = "npm test"

[scripts.run.game]
command = "electron ./game"
available_in = ["local"]

[scripts.run.lint]
command = "eslint ."
available_in = ["cloud"]

[network]
mac_only = ["https://user:notapassword@registry.corp.example/npm/", "*.internal.example"]
`;

type Turn = {
  spec: AgentSpawnSpec;
  tool(name: string, args?: Record<string, unknown>): Promise<string>;
  tools(): Promise<string[]>;
  finish(): void;
};

/** Setup and the host's own programs run for real; a "claude" launch is the stand-in. */
function spawners() {
  const direct = new DirectSpawner();
  const turns: Turn[] = [];
  const spawned: AgentSpawnSpec[] = [];
  const stand = (spec: AgentSpawnSpec) => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let done!: (code: number | null) => void;
    const exit = new Promise<number | null>((resolve) => (done = resolve));
    const end = (code: number | null) => {
      if (stdout.writableEnded) return;
      stdout.end();
      stderr.end();
      done(code);
    };
    const connect = async () => {
      const config = JSON.parse(spec.argv[spec.argv.lastIndexOf('--mcp-config') + 1]!) as { mcpServers: { sideboard: { url: string } } };
      const client = new Client({ name: 'stand-in', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(config.mcpServers.sideboard.url), { requestInit: { headers: { Authorization: spec.env.SIDEBOARD_CLOUD_TOOLS_BEARER! } } }));
      return client;
    };
    turns.push({
      spec,
      tool: async (name, args = {}) => {
        const client = await connect();
        const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
        await client.close();
        return result.content[0]!.text;
      },
      tools: async () => {
        const client = await connect();
        const names = (await client.listTools()).tools.map((t) => t.name);
        await client.close();
        return names;
      },
      finish: () => {
        stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', session_id: 's1' })}\n`);
        end(0);
      },
    });
    return { stdout, stderr, exit, kill: () => end(null), write: () => {}, endInput: () => {} };
  };
  const spawner: AgentSpawner = {
    spawn: (spec) => {
      spawned.push(spec);
      return spec.argv.includes('--mcp-config') ? stand(spec) : direct.spawn(spec);
    },
    killAll: () => direct.killAll(),
  };
  return { spawner, turns, setups: () => spawned.filter((s) => s.argv[0] === '/bin/bash') };
}

describe('C5: repo setup and script sides in a cloud workspace', { timeout: 90_000 }, () => {
  let stack: CloudStack | undefined;
  let ws: Awaited<ReturnType<typeof startWorkspaces>> | undefined;
  afterEach(async () => {
    await ws?.close();
    await stack?.close();
    ws = undefined;
    stack = undefined;
  });

  async function workspace(settings: string, opts: { setupTimeoutMs?: number } = {}) {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    ws = await startWorkspaces(stack);
    const agents = spawners();
    const m = await ws.machine({ project: '/a', agent: 'claude', spawner: agents.spawner, baseEnv: { GH_TOKEN: TOKEN, CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, ...opts });
    const checkout = join(m.dir, 'checkout');
    const put = (path: string, content: string) => {
      mkdirSync(dirname(join(checkout, path)), { recursive: true });
      writeFileSync(join(checkout, path), content);
    };
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: checkout });
    put('.sideboard/settings.toml', settings);
    put('package-lock.json', '{}');
    const connect = async () => {
      m.start();
      await until(() => m.host.connected, 5000, 'workspace connected');
    };
    await connect();
    const send = async (text: string, chatId = 'c1') => expect((await workspaceOp(mac, m.workspaceId, 'send', { chatId, text })).view).toBe('applied');
    const turn = async (n: number) => {
      await until(() => agents.turns.length === n, 20_000, `turn ${n}`);
      return agents.turns[n - 1]!;
    };
    const file = (path: string) => (existsSync(join(checkout, path)) ? readFileSync(join(checkout, path), 'utf8') : '');
    const row = async () => {
      await mac.catchUp();
      return mac.state.rows![m.workspaceId]!;
    };
    return { mac, m, agents, checkout, put, file, connect, send, turn, row };
  }

  const log = (m: TestMachine) => readFileSync(join(m.dir, 'store', 'setup.log'), 'utf8');

  it('runs setup once before the first turn, with no sign-in, and again for a new lockfile or by hand', async () => {
    const { mac, m, agents, put, file, connect, send, turn, row } = await workspace(SETTINGS);
    await send('go');
    const first = await turn(1);
    // `setup_cloud` where there is one, and it had finished when the agent started.
    expect(file('setup-runs.txt')).toBe('linux\n');
    expect(log(m)).toContain('installing');
    expect((await row()).setup).toBe('setup-done');
    expect(agents.setups()).toHaveLength(1);
    expect(JSON.stringify(agents.setups()[0]!.env)).not.toContain(TOKEN);
    expect(file('setup-env.txt')).toContain('SIDEBOARD_IS_LOCAL=0');
    expect(file('setup-env.txt')).not.toContain(TOKEN);
    expect(file('setup-env.txt')).not.toMatch(/^(GH_TOKEN|GITHUB_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY)=/m);
    first.finish();

    // A stop and start runs nothing again.
    await m.stop();
    await connect();
    await send('again');
    (await turn(2)).finish();
    expect(file('setup-runs.txt')).toBe('linux\n');

    put('package-lock.json', '{"lockfileVersion":3}');
    await send('after a merge');
    (await turn(3)).finish();
    expect(file('setup-runs.txt')).toBe('linux\nlinux\n');

    expect((await workspaceOp(mac, m.workspaceId, 'setup', {})).view).toBe('applied');
    await until(() => file('setup-runs.txt') === 'linux\nlinux\nlinux\n', 15_000, 'setup ran by hand');
  });

  it('keeps Mac-only scripts and hosts off the cloud, and tells the turn so', async () => {
    const { send, turn } = await workspace(SETTINGS);
    await send('make the game');
    const agent = await turn(1);
    const told = agent.spec.argv.join('\n');
    expect(told).toContain('Mac-only run scripts (game)');
    expect(told).not.toContain('electron ./game');
    expect(told).toContain('registry.corp.example, *.internal.example');
    expect(told).toContain('never fetch a package of the same name');
    expect(told).not.toContain('notapassword');
    expect(await agent.tools()).toEqual(expect.arrayContaining(['list_run_scripts', 'leave_note_for_mac']));
    const listed = await agent.tool('list_run_scripts');
    expect(listed).toContain('- test: npm test');
    expect(listed).toContain('- lint: eslint .');
    expect(listed).not.toContain('electron');
    agent.finish();
  });

  it('shows a setup that fails, and runs the turn anyway', async () => {
    const { m, send, turn, row } = await workspace('[scripts]\nsetup = "echo cannot find libfoo; exit 3"\n');
    await send('go');
    const agent = await turn(1);
    expect(agent.spec.argv.join('\n')).toContain('setup failed (exit 3)');
    expect(agent.spec.argv.join('\n')).toContain('cannot find libfoo');
    expect((await row()).setup).toBe('setup-failed');
    expect(log(m)).toContain('cannot find libfoo');
    agent.finish();
    await until(() => m.host.store.transcript('c1').some((l) => l.text.includes('ok')), 10_000, 'the reply');
  });

  it('stops a setup that runs too long, and runs the turn anyway', async () => {
    const { send, turn, row } = await workspace('[scripts]\nsetup = "echo waiting; sleep 30"\n', { setupTimeoutMs: 500 });
    await send('go');
    const agent = await turn(1);
    expect(agent.spec.argv.join('\n')).toContain('timed out');
    expect((await row()).setup).toBe('setup-timed-out');
    agent.finish();
  });

  it('leaves a run script for the Mac by name, one note per script, and again after it was dismissed', async () => {
    const { mac, m, send, turn, row } = await workspace(SETTINGS);
    await send('make the game');
    const agent = await turn(1);
    const leave = (script: string, note = 'Check level 2.') => agent.tool('leave_note_for_mac', { script, note });
    expect(await leave('deploy')).toContain('has no run script named "deploy". Its run scripts: game, test, lint');
    expect(await leave('game')).toContain('Left for the Mac.');

    const dir = join(m.dir, 'mac');
    mkdirSync(dir);
    const repo = new MacCloudRepo({ dir: () => dir, client: () => mac });
    const waiting = async () => openNotes(dir, await row());
    const [first, ...more] = await waiting();
    expect(more).toEqual([]);
    expect(first).toMatchObject({ chatId: 'c1', script: 'game', text: 'Check level 2.', branch: 'main' });

    expect(await leave('game', 'Level 3 too.')).toContain('replaces the note you left before');
    const [second, ...others] = await waiting();
    expect(others).toEqual([]);
    expect(second).toMatchObject({ text: 'Level 3 too.' });

    expect(await repo.decideNote(m.workspaceId, second!.noteId, 'dismiss')).toEqual({ ok: true, message: 'Dismissed.' });
    expect(await waiting()).toEqual([]);
    expect((await repo.decideNote(m.workspaceId, second!.noteId, 'dismiss')).ok).toBe(false);
    // The same words at the same commit wait again: nothing says "already waiting" about one that is gone.
    expect(await leave('game', 'Level 3 too.')).toContain('Left for the Mac.');
    expect(await waiting()).toHaveLength(1);
    agent.finish();
  });

  it('runs setup again after the machine stops partway through one', async () => {
    const settings = `[scripts]\nsetup = "if [ -f hang ]; then rm hang; sleep 30; fi; echo ran >> setup-runs.txt"\n`;
    const { mac, m, put, file, connect, send, turn, row } = await workspace(settings);
    await send('go');
    (await turn(1)).finish();
    expect(file('setup-runs.txt')).toBe('ran\n');

    put('hang', '');
    expect((await workspaceOp(mac, m.workspaceId, 'setup', {})).view).toBe('applied');
    await until(() => file('hang') === '' && !existsSync(join(m.dir, 'checkout', 'hang')), 10_000, 'setup is under way');
    expect((await row()).setup).toBe('setup-running');
    await m.stop();
    await connect();
    await until(() => file('setup-runs.txt') === 'ran\nran\n', 15_000, 'it ran again');
    await send('after');
    (await turn(2)).finish();
    expect((await row()).setup).toBe('setup-done');
  });

  it('keeps the setup log to two capped files while a setup prints without end', async () => {
    const { m, send, turn } = await workspace(`[scripts]\nsetup = "head -c 3000000 /dev/zero | tr '\\\\0' a | fold -w 1000"\n`);
    await send('go');
    (await turn(1)).finish();
    const size = (name: string) => statSync(join(m.dir, 'store', name)).size;
    expect(size('setup.log')).toBeLessThanOrEqual(1024 * 1024);
    expect(size('setup.log.1')).toBeLessThanOrEqual(1024 * 1024);
  });

  it('says on the workspace’s row that its protocol does not match the cloud host’s', async () => {
    // The workspace sends the number it was built with, so an older one is played at the host's door.
    type Door = { onMessage(conn: unknown, msg: { type: string; stackProtocol?: number }): void };
    const door = HostWorkspaces.prototype as unknown as Door;
    const real = door.onMessage;
    let older = false;
    const spy = vi.spyOn(door, 'onMessage').mockImplementation(function (this: Door, conn, msg) {
      real.call(this, conn, older && msg.type === 'hello' ? { ...msg, stackProtocol: 5 } : msg);
    });
    try {
      const { m, connect, row } = await workspace(SETTINGS);
      await m.stop();
      older = true;
      m.start();
      await expect.poll(async () => (await row()).upgrade, { timeout: 10_000 }).toBe(true);
      await m.stop();
      older = false;
      await connect();
      await expect.poll(async () => (await row()).upgrade, { timeout: 10_000 }).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});
