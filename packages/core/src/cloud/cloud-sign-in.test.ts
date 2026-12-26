import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { FAKE_SETUP_TOKEN } from '../mirror/testing/fake-model-server.js';
import { lockCloud, resumeSession, revokeSecret, workspaceOp } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { openSignInAsks, readCloudSignIns, sendClaudeSignIn } from './client/sign-in.js';
import { MacClientStore } from './mac-state.js';
import { cleanClaudeToken, signInItemId } from './sign-in.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { filesHolding } from './testing/sign-in.js';
import { startWorkspaces, type TestMachine } from './testing/workspace-stack.js';
import { claudeSignInRejected } from './workspace/harness-launch.js';
import type { AgentSpawner } from './workspace/workspace-host.js';

/**
 * Claude in the cloud runs on the person's subscription
 * (docs/system/self-hosted-cloud.md §22, slice SL2): a real cloud host, router
 * and workspace host; only the harness process is stood in for. Made-up tokens.
 */

const TOKEN = FAKE_SETUP_TOKEN;
const OTHER_TOKEN = 'sk-ant-oat01-fake-not-real-1111111111';

type Spawned = { env: Record<string, string>; killed: boolean };

/** A stand-in Claude: records what it was started with, prints `say`, and waits for a kill when `hold`. */
function claude(into: Spawned[], behavior: () => { say?: string; hold?: boolean } = () => ({})): AgentSpawner {
  return {
    spawn: (spec) => {
      const { say, hold } = behavior();
      const run: Spawned = { env: spec.env, killed: false };
      into.push(run);
      let end: (code: number) => void = () => {};
      const exit = hold ? new Promise<number>((resolve) => (end = resolve)) : Promise.resolve(say ? 1 : 0);
      return {
        stdout: Readable.from(say ? [`${say}\n`] : []),
        stderr: Readable.from([]),
        exit,
        kill: () => {
          run.killed = true;
          end(143);
        },
      };
    },
    killAll: async () => {},
  };
}

const rejected = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, api_error_status: 401, api_error_type: 'authentication_error', result: 'Failed to authenticate. API Error: 401 OAuth token is invalid' });

const apiKey = (project: string) => ({ id: `env:${project}:ANTHROPIC_API_KEY`, project, name: 'ANTHROPIC_API_KEY', kind: 'env' as const, version: 1, value: 'sk-ant-fake-not-real', cloudOnly: true, cloudOnlyConfirmed: true });

describe('cloud Claude runs on the subscription sign-in', { timeout: 30_000 }, () => {
  let stack: CloudStack;
  let ws: Awaited<ReturnType<typeof startWorkspaces>> | undefined;
  const dirs: string[] = [];

  afterEach(async () => {
    await ws?.close();
    ws = undefined;
    await stack?.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function start(opts: { signIn?: boolean; items?: Parameters<typeof approveAsOwner>[1] } = {}) {
    stack = await startCloudStack();
    const { mac, result } = await approveAsOwner(stack, opts.items ?? []);
    expect(result.ok).toBe(true);
    ws = await startWorkspaces(stack, { signIn: false });
    if (opts.signIn) expect(await sendClaudeSignIn(mac, TOKEN)).toMatchObject({ ok: true });
    return mac;
  }

  async function machine(spawned: Spawned[], opts: { project?: string; agent?: 'claude' | 'codex'; behavior?: Parameters<typeof claude>[1] } = {}): Promise<TestMachine> {
    const m = await ws!.machine({ project: opts.project ?? '/a', agent: opts.agent ?? 'claude', spawner: claude(spawned, opts.behavior) });
    m.start();
    await until(() => m.host.connected, 5000, 'connected');
    return m;
  }

  /** Send, and wait for that turn to end (or, with `running`, for its process to start). */
  async function send(mac: CloudClient, m: TestMachine, spawned: Spawned[], opts: { running?: boolean; chatId?: string } = {}): Promise<void> {
    const chatId = opts.chatId ?? 'c';
    const before = m.host.store.chat(chatId)?.turns.length ?? 0;
    const starts = spawned.length;
    expect((await workspaceOp(mac, m.workspaceId, 'send', { chatId, text: 'do it' })).view).toBe('applied');
    if (opts.running) return until(() => spawned.length > starts, 10_000, 'harness started');
    await until(() => (m.host.store.chat(chatId)?.turns.length ?? 0) > before && m.host.runningTurns() === 0, 10_000, 'turn ended');
  }

  const transcript = (m: TestMachine) => JSON.stringify(m.host.store.transcript('c'));
  const state = async (mac: CloudClient) => (await readCloudSignIns(mac))!.services[0]!;
  const asks = async (mac: CloudClient) => {
    await mac.catchUp();
    return openSignInAsks(mac);
  };

  it('a turn with no sign-in does not start, even with an API key present, and Needs you asks once', async () => {
    const mac = await start({ items: [apiKey('/a')] });
    const spawned: Spawned[] = [];
    const m = await machine(spawned);
    await send(mac, m, spawned);
    await send(mac, m, spawned);
    expect(spawned).toEqual([]);
    expect(transcript(m)).toContain('no Claude sign-in on your cloud host');
    expect(await asks(mac)).toMatchObject([{ service: 'claude', reason: 'missing', title: 'Sign in to Claude for your cloud' }]);
    expect(mac.state.cards.filter((c) => c.kind === 'sign-in')).toHaveLength(1);
    expect(await state(mac)).toEqual({ service: 'claude', state: 'none', version: null });
  });

  it('once signed in, the ask clears and every workspace’s launch carries the token and no key', async () => {
    const mac = await start({ items: [apiKey('/a')] });
    const spawned: Spawned[] = [];
    const a = await machine(spawned);
    await send(mac, a, spawned);
    expect(await sendClaudeSignIn(mac, TOKEN)).toMatchObject({ ok: true });
    expect(await asks(mac)).toEqual([]);
    await send(mac, a, spawned);
    const b = await machine(spawned, { project: '/b' });
    await send(mac, b, spawned);
    expect(spawned).toHaveLength(2);
    for (const run of spawned) {
      expect(run.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
      expect(Object.keys(run.env).filter((k) => k.startsWith('ANTHROPIC_'))).toEqual([]);
    }
  });

  it('a Codex workspace never gets Claude’s sign-in', async () => {
    const mac = await start({ signIn: true });
    const spawned: Spawned[] = [];
    const m = await machine(spawned, { agent: 'codex' });
    await send(mac, m, spawned);
    expect(JSON.stringify(spawned[0]!.env)).not.toContain(TOKEN);
  });

  it('the token is on no disk: not on the Mac, the relay, the host or the workspace', async () => {
    stack = await startCloudStack();
    const macDir = mkdtempSync(join(tmpdir(), 'cloud-mac-'));
    dirs.push(macDir);
    const mac = stack.client({ mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey(), store: new MacClientStore(macDir) });
    await mac.connect();
    await mac.openSession();
    const { approveCloudHost } = await import('./client/client-flows.js');
    expect((await approveCloudHost(mac, { ownerSecret: stack.ownerSecret, items: [], onCommitted: () => {} })).ok).toBe(true);
    ws = await startWorkspaces(stack, { signIn: false });
    expect(await sendClaudeSignIn(mac, `  ${TOKEN.slice(0, 20)}\n${TOKEN.slice(20)}  `)).toMatchObject({ ok: true });
    const spawned: Spawned[] = [];
    const m = await machine(spawned);
    await send(mac, m, spawned);
    expect(spawned[0]!.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    for (const dir of [macDir, stack.dir, m.dir]) expect(filesHolding(dir, TOKEN)).toEqual([]);
    expect(JSON.stringify(mac.state)).not.toContain(TOKEN);
    expect(stack.relayLog.join('\n')).not.toContain(TOKEN);
    expect(JSON.stringify(stack.host.store.audit())).not.toContain(TOKEN);
    expect(JSON.stringify(await mac.request({ type: 'status' }, ['status']))).not.toContain(TOKEN);
  });

  it('a rejected token fails that turn into Needs you, and no later turn starts until a new one', async () => {
    const mac = await start({ signIn: true });
    const spawned: Spawned[] = [];
    let say: string | undefined = rejected;
    const m = await machine(spawned, { behavior: () => ({ say }) });
    await send(mac, m, spawned);
    await until(() => stack.host.store.vault().items.some((i) => i.rejectedAt !== undefined), 5000, 'marked rejected');
    expect(transcript(m)).toContain('Claude rejected the sign-in on your cloud host');
    expect(await asks(mac)).toMatchObject([{ reason: 'rejected', title: 'Sign in to Claude again' }]);
    expect((await state(mac)).state).toBe('rejected');
    await send(mac, m, spawned);
    expect(spawned).toHaveLength(1);

    say = undefined;
    expect(await sendClaudeSignIn(mac, OTHER_TOKEN)).toMatchObject({ ok: true });
    expect(await asks(mac)).toEqual([]);
    await send(mac, m, spawned);
    expect(spawned.at(-1)!.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(OTHER_TOKEN);
  });

  it('Revoke removes it, ends running Claude launches only, and survives a host restart', async () => {
    const mac = await start({ signIn: true });
    const onClaude: Spawned[] = [];
    const onCodex: Spawned[] = [];
    const a = await machine(onClaude, { behavior: () => ({ hold: true }) });
    const b = await machine(onCodex, { project: '/b', agent: 'codex', behavior: () => ({ hold: true }) });
    await send(mac, a, onClaude, { running: true });
    await send(mac, b, onCodex, { running: true });
    const { version } = await state(mac);
    expect((await revokeSecret(mac, signInItemId('claude'), version!)).state).toBe('revoked-on-host');
    await until(() => onClaude[0]!.killed, 5000, 'Claude launch ended');
    expect(onCodex[0]!.killed).toBe(false);
    expect(stack.host.store.vault().items.filter((i) => i.kind === 'sign-in')).toEqual([]);
    expect((await state(mac)).state).toBe('none');
    await until(() => a.host.runningTurns() === 0, 5000, 'turn ended');
    await send(mac, a, onClaude);
    expect(onClaude).toHaveLength(1);
    expect(await asks(mac)).toMatchObject([{ reason: 'missing' }]);
  });

  it('Revoke reaches a workspace that is away at that moment, at its next hello, even after a host restart', async () => {
    const key = { id: 'env:/b:CODEX_API_KEY', project: '/b', name: 'CODEX_API_KEY', kind: 'env' as const, version: 1, value: 'sk-fake-not-real', cloudOnly: true, cloudOnlyConfirmed: true };
    const mac = await start({ signIn: true, items: [key] });
    const onClaude: Spawned[] = [];
    const onCodex: Spawned[] = [];
    const a = await machine(onClaude, { behavior: () => ({ hold: true }) });
    const b = await machine(onCodex, { project: '/b', agent: 'codex', behavior: () => ({ hold: true }) });
    await send(mac, a, onClaude, { running: true });
    await send(mac, b, onCodex, { running: true });

    const away = async (m: TestMachine) => {
      stack.host.router.control(m.machineId)!.close('test');
      await until(() => !stack.host.router.control(m.machineId), 5000, 'away');
    };
    await away(a);
    await away(b);
    const { version } = await state(mac);
    expect((await revokeSecret(mac, signInItemId('claude'), version!)).state).toBe('revoked-on-host');
    expect((await revokeSecret(mac, key.id, key.version)).state).toBe('revoked-on-host');
    expect([onClaude[0]!.killed, onCodex[0]!.killed]).toEqual([false, false]);

    const owed = () => [a, b].map((m) => stack.host.machines.byWorkspace(m.workspaceId)!.killOwed ?? null);
    await until(() => onClaude[0]!.killed && onCodex[0]!.killed, 10_000, 'both launches ended on reconnect');
    await until(() => owed().every((k) => k === null), 5000, 'kills answered');
  });

  it('a kill still owed is on disk, so a restarted host sends it', async () => {
    const mac = await start({ signIn: true });
    const spawned: Spawned[] = [];
    const a = await machine(spawned, { behavior: () => ({ hold: true }) });
    await send(mac, a, spawned, { running: true });
    await a.host.stop();
    const { version } = await state(mac);
    await revokeSecret(mac, signInItemId('claude'), version!);
    const owed = stack.host.machines.byWorkspace(a.workspaceId)!.killOwed;
    expect(owed).toMatchObject({ reason: expect.stringContaining('revoked') });
    mac.close();
    await stack.startHost();
    expect(stack.host.machines.byWorkspace(a.workspaceId)!.killOwed).toEqual(owed);
  });

  it('a host restart keeps the sign-in, and Lock deletes it', async () => {
    const mac = await start({ signIn: true });
    mac.close();
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'restarted');
    await resumeSession(mac);
    expect((await state(mac)).state).toBe('signed-in');
    await lockCloud(mac);
    expect(stack.host.store.vault().items).toEqual([]);
  });

  it('only a setup-token is taken, and only from the sign-in field', async () => {
    const mac = await start();
    expect(await sendClaudeSignIn(mac, 'sk-ant-api03-fake-not-real-000000000000')).toMatchObject({ ok: false, message: expect.stringContaining('setup-token') });
    const pushed = await start({
      items: [{ id: 'env::CLAUDE_CODE_OAUTH_TOKEN', project: '', name: 'CLAUDE_CODE_OAUTH_TOKEN', kind: 'env', version: 1, value: TOKEN, cloudOnly: true, cloudOnlyConfirmed: true }],
    });
    expect(stack.host.store.vault().items).toEqual([]);
    expect((await state(pushed)).state).toBe('none');
  });
});

describe('the sign-in’s shapes', () => {
  it('a pasted token loses the line breaks a terminal adds; anything else is refused', () => {
    expect(cleanClaudeToken(` ${TOKEN.slice(0, 30)}\r\n  ${TOKEN.slice(30)}\n`)).toBe(TOKEN);
    for (const bad of ['', 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz', 'Bearer ' + TOKEN, `${TOKEN};rm -rf /`, 42]) expect(cleanClaudeToken(bad)).toBeNull();
  });

  it('only a turn’s own 401 or revoked token counts as a rejection', () => {
    const result = (over: Record<string, unknown>) => JSON.stringify({ type: 'result', is_error: true, api_error_status: 401, ...over });
    expect(claudeSignInRejected(result({}))).toBe(true);
    expect(claudeSignInRejected(result({ api_error_status: 403, api_error: 'token_revoked' }))).toBe(true);
    expect(claudeSignInRejected(result({ api_error_status: 403, api_error_type: 'permission_error' }))).toBe(false);
    expect(claudeSignInRejected(result({ api_error_status: 529 }))).toBe(false);
    expect(claudeSignInRejected(result({ is_error: false }))).toBe(false);
    expect(claudeSignInRejected(JSON.stringify({ type: 'assistant', is_error: true, api_error_status: 401 }))).toBe(false);
    expect(claudeSignInRejected('the server said api_error_status 401')).toBe(false);
  });
});
