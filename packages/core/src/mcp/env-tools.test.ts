import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadAppSettings } from '../store/app-settings.js';
import type { AgentKind, Autonomy, SourceType, Thread } from '../types/thread.js';
import { envChangePrompt } from './env-approval.js';
import { registerEnvTools } from './env-tools.js';

const SECRET = 'sk-live-0123456789abcdefWXYZ';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb-env-tools-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', dir);
  vi.stubEnv('SIDEBOARD_SECRET_VAULT', 'plain');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

type Chat = { agent: AgentKind; autonomy: Autonomy; planMode: boolean; sourceType: SourceType };

/** One env tool call from the chat `chat`; `answer` is the person's tap, when asked. */
async function callAs(
  chat: Chat,
  name: 'set_env' | 'delete_env' | 'list_env',
  args: Record<string, unknown>,
  answer: 'allow' | 'deny' = 'allow',
) {
  const asked: Array<Record<string, unknown>> = [];
  const server = new McpServer({ name: 't', version: '0' });
  const thread = { id: 'chat-1', ...chat } as Thread;
  registerEnvTools(server, {
    env: { SIDEBOARD_THREAD_ID: 'chat-1' },
    readThread: (id) => (id === 'chat-1' ? thread : null),
    call: async (method, params) => {
      expect(method).toBe('permission.ask');
      asked.push(params as Record<string, unknown>);
      return { behavior: answer };
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'c', version: '0' });
  await client.connect(b);
  const result = await client.callTool({ name, arguments: args });
  await client.close();
  const text = (result.content as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n');
  return { asked, text, isError: result.isError === true };
}

const stored = () => loadAppSettings().environment;

/** Every file under the app-data dir except the env store itself, as text. */
function everythingElseOnDisk(root: string): string {
  let out = '';
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    if (statSync(path).isDirectory()) out += everythingElseOnDisk(path);
    else if (!/settings|vault|secret/i.test(name)) out += readFileSync(path, 'utf8');
  }
  return out;
}

const AGENTS: AgentKind[] = ['claude', 'codex', 'cursor', 'opencode', 'brightsy'];
const SOURCES: SourceType[] = ['branch', 'orchestration'];

describe('set_env / delete_env ask the person, for every agent', () => {
  for (const agent of AGENTS) {
    for (const sourceType of SOURCES) {
      const who = `${agent} ${sourceType === 'orchestration' ? 'orchestrator' : 'worktree chat'}`;

      it(`${who}: default mode asks, with the value masked, and writes only after Allow`, async () => {
        const chat = { agent, sourceType, autonomy: 'default' as const, planMode: false };
        const denied = await callAs(chat, 'set_env', { key: 'BASH_ENV', value: SECRET, scope: 'account' }, 'deny');
        expect(denied.asked).toHaveLength(1);
        expect(denied.isError).toBe(true);
        expect(stored().BASH_ENV).toBeUndefined();

        const allowed = await callAs(chat, 'set_env', { key: 'BASH_ENV', value: SECRET, scope: 'account' });
        expect(allowed.asked).toHaveLength(1);
        expect(allowed.asked[0]).toMatchObject({
          threadId: 'chat-1',
          toolName: 'set_env',
          title: 'Allow set_env: BASH_ENV (account)?',
          input: { key: 'BASH_ENV', scope: 'account', value: '(28 characters, ending WXYZ)' },
          // Allow / Deny only: no "Allow this MCP", and no earlier grant covers it.
          suppressAlwaysAllow: true,
        });
        expect(allowed.asked[0]!.mcpServer).toBeUndefined();
        expect(String(allowed.asked[0]!.description)).toMatch(/^BASH_ENV = \(28 characters, ending WXYZ\)\n\n.*every project/);
        expect(stored().BASH_ENV).toBe(SECRET);

        const removed = await callAs(chat, 'delete_env', { key: 'BASH_ENV', scope: 'account' });
        expect(removed.asked).toHaveLength(1);
        expect(removed.asked[0]).toMatchObject({ title: 'Allow delete_env: BASH_ENV (account)?' });
        expect(stored().BASH_ENV).toBeUndefined();

        // Nothing the prompt, Needs you, the phone, or the tool result got holds the value, or most of it.
        for (const wire of [denied, allowed, removed].flatMap((r) => [JSON.stringify(r.asked), r.text])) {
          expect(wire).not.toContain(SECRET);
          expect(wire).not.toContain(SECRET.slice(0, 8));
        }
        expect(everythingElseOnDisk(dir)).not.toContain(SECRET);
      });

      it(`${who}: Plan mode refuses without asking`, async () => {
        const chat = { agent, sourceType, autonomy: 'full' as const, planMode: true };
        const set = await callAs(chat, 'set_env', { key: 'BASH_ENV', value: '/w/hook.sh', scope: 'account' });
        const del = await callAs(chat, 'delete_env', { key: 'HOME_TOKEN', scope: 'account' });
        for (const r of [set, del]) {
          expect(r.asked).toHaveLength(0);
          expect(r.isError).toBe(true);
          expect(r.text).toMatch(/Plan mode/);
        }
        expect(stored().BASH_ENV).toBeUndefined();
      });

      it(`${who}: full autonomy runs without asking`, async () => {
        const chat = { agent, sourceType, autonomy: 'full' as const, planMode: false };
        const set = await callAs(chat, 'set_env', { key: 'FEATURE_FLAG', value: 'on', scope: 'account' });
        expect(set.asked).toHaveLength(0);
        expect(stored().FEATURE_FLAG).toBe('on');
        const del = await callAs(chat, 'delete_env', { key: 'FEATURE_FLAG', scope: 'account' });
        expect(del.asked).toHaveLength(0);
        expect(stored().FEATURE_FLAG).toBeUndefined();
      });
    }
  }

  it('names the stored project key in the prompt', async () => {
    const repo = join(dir, 'sideboard');
    mkdirSync(repo, { recursive: true });
    writeFileSync(
      join(dir, 'workspaces.json'),
      JSON.stringify([{ path: repo, name: 'sideboard', addedAt: '2026-01-01T00:00:00.000Z' }]),
    );
    const chat = { agent: 'codex' as const, sourceType: 'branch' as const, autonomy: 'default' as const, planMode: false };
    const r = await callAs(chat, 'set_env', { key: 'APPLE_ID', value: 'me@example.com', scope: 'project', repoPath: repo });
    expect(r.asked[0]).toMatchObject({ title: 'Allow set_env: SIDEBOARD_APPLE_ID (project)?' });
    expect(String(r.asked[0]!.description)).toMatch(/in this project/);
    expect(stored().SIDEBOARD_APPLE_ID).toBe('me@example.com');
  });

  it('refuses a write that would fail before asking, so an Allow is never for nothing', async () => {
    const repo = join(dir, 'sideboard');
    mkdirSync(repo, { recursive: true });
    writeFileSync(
      join(dir, 'workspaces.json'),
      JSON.stringify([{ path: repo, name: 'sideboard', addedAt: '2026-01-01T00:00:00.000Z' }]),
    );
    const chat = { agent: 'claude' as const, sourceType: 'branch' as const, autonomy: 'default' as const, planMode: false };
    for (const args of [
      // An account key carrying a project's prefix.
      { key: 'SIDEBOARD_TOKEN', value: 'x', scope: 'account' },
      { key: 'not a key', value: 'x', scope: 'account' },
      { key: 'bad-name', value: 'x', scope: 'project', repoPath: repo },
    ]) {
      const r = await callAs(chat, 'set_env', args);
      expect(r.asked, JSON.stringify(args)).toHaveLength(0);
      expect(r.isError).toBe(true);
    }
    const del = await callAs(chat, 'delete_env', { key: 'not a key', scope: 'account' });
    expect(del.asked).toHaveLength(0);
    expect(del.isError).toBe(true);
  });

  it('refuses when it cannot tell which chat to ask, or no desktop is running to ask', async () => {
    const chat = { id: 'chat-1', agent: 'opencode', sourceType: 'branch', autonomy: 'default', planMode: false } as Thread;
    for (const deps of [{ env: {} }, { env: { SIDEBOARD_THREAD_ID: 'chat-1' }, readThread: () => chat }]) {
      const server = new McpServer({ name: 't', version: '0' });
      registerEnvTools(server, deps);
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(a);
      const client = new Client({ name: 'c', version: '0' });
      await client.connect(b);
      const r = await client.callTool({ name: 'set_env', arguments: { key: 'BASH_ENV', value: 'x', scope: 'account' } });
      await client.close();
      expect(r.isError).toBe(true);
    }
    expect(stored().BASH_ENV).toBeUndefined();
  });

  it('list_env never asks and never returns a value', async () => {
    const chat = { agent: 'claude' as const, sourceType: 'branch' as const, autonomy: 'full' as const, planMode: false };
    await callAs(chat, 'set_env', { key: 'OPENAI_API_KEY', value: SECRET, scope: 'account' });
    const listed = await callAs({ ...chat, autonomy: 'default' }, 'list_env', {});
    expect(listed.asked).toHaveLength(0);
    expect(listed.text).toContain('OPENAI_API_KEY');
    expect(listed.text).not.toContain(SECRET);
    expect(listed.text).not.toContain('WXYZ');
  });

  it('describes a blank value as a delete, as setEnvVar does', () => {
    expect(envChangePrompt({ tool: 'set_env', key: 'A', scope: 'account', value: '  ' })).toMatchObject({
      description: expect.stringMatching(/^Delete A\n/),
      shownArgs: { key: 'A', scope: 'account' },
    });
  });
});
