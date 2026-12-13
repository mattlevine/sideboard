import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  listMcpServers,
  mcpServerFingerprint,
  mcpServerSecretsPath,
  mcpServersPath,
  recordMcpServerStatus,
  redactMcpSecrets,
  removeMcpServer,
  resolveMcpServersFor,
  saveMcpServer,
  setMcpServerEnabled,
} from './mcp-servers.js';
import { registeredMcpServersForThread } from '../agents/registered-mcp.js';

let dataDir: string;
let repoA: string;
let repoB: string;

function register(...repos: Array<{ path: string; name: string }>) {
  writeFileSync(
    join(dataDir, 'workspaces.json'),
    JSON.stringify(repos.map((r) => ({ ...r, addedAt: '2026-12-01T00:00:00.000Z' }))),
  );
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sb-mcp-servers-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  vi.stubEnv('SIDEBOARD_SECRET_VAULT', 'plain');
  repoA = join(dataDir, 'alpha');
  repoB = join(dataDir, 'beta');
  mkdirSync(join(repoA, '.git'), { recursive: true });
  mkdirSync(join(repoB, '.git'), { recursive: true });
  register({ path: repoA, name: 'alpha' }, { path: repoB, name: 'beta' });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

const everything = {
  name: 'everything',
  scope: { kind: 'all' as const },
  transport: 'stdio' as const,
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-everything'],
  env: [{ key: 'EVERYTHING_TOKEN', value: 'tok-global-123' }],
};

describe('registered MCP servers: scope', () => {
  beforeEach(() => {
    saveMcpServer(everything);
    saveMcpServer({
      name: 'alpha-only',
      scope: { kind: 'project', repo: repoA },
      transport: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: [{ key: 'Authorization', value: 'Bearer alpha-secret-456' }],
    });
  });

  it('gives a project its servers plus All projects, and never another project\'s', () => {
    expect(resolveMcpServersFor(repoA).map((s) => s.name)).toEqual(['everything', 'alpha-only']);
    expect(resolveMcpServersFor(repoB).map((s) => s.name)).toEqual(['everything']);
    expect(resolveMcpServersFor(null).map((s) => s.name)).toEqual(['everything']);
  });

  it('resolves a chat from its repo, and a linked worktree inside the repo folder', () => {
    const t = (repoPath: string, worktreePath = repoPath) =>
      registeredMcpServersForThread({ repoPath, worktreePath }).map((s) => s.name);
    expect(t(repoA)).toEqual(['everything', 'alpha-only']);
    expect(t(repoB)).toEqual(['everything']);
    expect(t('', join(repoA, 'packages'))).toEqual(['everything', 'alpha-only']);
    // An unregistered folder: All projects only.
    expect(t(join(dataDir, 'elsewhere'))).toEqual(['everything']);
  });

  it('gives orchestration and Global chats none (they read list_mcp_servers)', () => {
    const t = (thread: { sourceType?: string; repoPath: string; worktreePath: string }) =>
      registeredMcpServersForThread(thread as Parameters<typeof registeredMcpServersForThread>[0]);
    expect(t({ sourceType: 'orchestration', repoPath: repoA, worktreePath: repoA })).toEqual([]);
    expect(t({ repoPath: '__global__', worktreePath: dataDir })).toEqual([]);
  });

  it('reaches nobody once the owning project is removed (orphaned)', () => {
    register({ path: repoB, name: 'beta' });
    expect(resolveMcpServersFor(repoB).map((s) => s.name)).toEqual(['everything']);
    expect(
      registeredMcpServersForThread({ repoPath: repoA, worktreePath: repoA }).map((s) => s.name),
    ).toEqual(['everything']);
  });

  it('drops a disabled server everywhere', () => {
    const id = listMcpServers().find((s) => s.name === 'everything')!.id;
    setMcpServerEnabled(id, false);
    expect(resolveMcpServersFor(repoA).map((s) => s.name)).toEqual(['alpha-only']);
    expect(resolveMcpServersFor(null)).toEqual([]);
  });
});

describe('registered MCP servers: secrets', () => {
  it('keeps values out of mcp-servers.json and in the secrets file', () => {
    saveMcpServer(everything);
    const plain = readFileSync(mcpServersPath(), 'utf8');
    expect(plain).toContain('EVERYTHING_TOKEN');
    expect(plain).not.toContain('tok-global-123');
    expect(readFileSync(mcpServerSecretsPath(), 'utf8')).toContain('tok-global-123');
    expect(JSON.stringify(listMcpServers())).not.toContain('tok-global-123');
    expect(resolveMcpServersFor(null)[0]!.env).toEqual({ EVERYTHING_TOKEN: 'tok-global-123' });
  });

  it('keeps a saved value when the edit leaves it blank, and drops a removed key', () => {
    const [saved] = saveMcpServer({
      ...everything,
      env: [...everything.env, { key: 'LOG_LEVEL', value: 'debug' }],
    });
    saveMcpServer({ ...everything, id: saved!.id, env: [{ key: 'EVERYTHING_TOKEN' }] });
    expect(resolveMcpServersFor(null)[0]!.env).toEqual({ EVERYTHING_TOKEN: 'tok-global-123' });
    expect(listMcpServers()[0]!.envKeys).toEqual(['EVERYTHING_TOKEN']);
  });

  it('removes the vault entry with the server', () => {
    const [saved] = saveMcpServer(everything);
    removeMcpServer(saved!.id);
    expect(listMcpServers()).toEqual([]);
    expect(readFileSync(mcpServerSecretsPath(), 'utf8')).not.toContain('tok-global-123');
  });

  it('redacts every stored value at any length, the bare bearer token, and URL-encoded forms', () => {
    const server = {
      id: 'x',
      name: 'r',
      transport: 'http' as const,
      url: 'https://x',
      headers: { Authorization: 'Bearer ab', 'X-Pin': '7', 'X-Q': 'a+b/c' },
    };
    expect(redactMcpSecrets('401 for Bearer ab / ab / pin 7 / q=a%2Bb%2Fc / a+b/c', server)).toBe(
      '401 for *** / *** / pin *** / q=*** / ***',
    );
    // A value is never read as a pattern.
    expect(redactMcpSecrets('x.*y', { ...server, headers: { A: '.*' } })).toBe('x***y');
  });

  it('keeps a Test result only when the tested configuration is still current', () => {
    const [saved] = saveMcpServer(everything);
    const tested = mcpServerFingerprint(saved!);
    const status = { state: 'connected' as const, tools: 3, at: '2026-12-13T00:00:00.000Z' };
    // Edited (scope) while the test ran: dropped.
    saveMcpServer({ ...everything, id: saved!.id, scope: { kind: 'project', repo: repoA } });
    expect(recordMcpServerStatus(saved!.id, status, tested)[0]!.status).toBeUndefined();
    // New value, same keys: dropped.
    const current = listMcpServers()[0]!;
    const before = mcpServerFingerprint(current);
    saveMcpServer({ ...everything, id: saved!.id, scope: current.scope, env: [{ key: 'EVERYTHING_TOKEN', value: 'rotated' }] });
    expect(recordMcpServerStatus(saved!.id, status, before)[0]!.status).toBeUndefined();
    // Unchanged, or only toggled: kept.
    const now = listMcpServers()[0]!;
    setMcpServerEnabled(now.id, false);
    expect(recordMcpServerStatus(now.id, status, mcpServerFingerprint(now))[0]!.status).toEqual(status);
    // Removed while testing: nothing written back.
    removeMcpServer(now.id);
    expect(recordMcpServerStatus(now.id, status, mcpServerFingerprint(now))).toEqual([]);
  });
});

describe('registered MCP servers: edits', () => {
  it('an edit that does not name enabled keeps the persisted switch', () => {
    // The editor opened while the server was on; the person then switched it off.
    const [saved] = saveMcpServer(everything);
    setMcpServerEnabled(saved!.id, false);
    const [edited] = saveMcpServer({ ...everything, id: saved!.id, scope: { kind: 'project', repo: repoA } });
    expect(edited!.enabled).toBe(false);
    expect(saveMcpServer({ ...everything, id: saved!.id, enabled: true })[0]!.enabled).toBe(true);
  });

  it('stores stdio arguments exactly: empty and space-padded ones included', () => {
    const args = ['-y', '', '  padded  ', ' lead', 'trail ', '{"a": 1}'];
    const [saved] = saveMcpServer({ ...everything, args });
    expect(saved!.args).toEqual(args);
    expect(listMcpServers()[0]!.args).toEqual(args);
    expect(resolveMcpServersFor(null)[0]!.args).toEqual(args);
  });
});

describe('registered MCP servers: validation', () => {
  it('refuses Sideboard\'s own names and duplicates', () => {
    for (const name of ['sideboard', 'sideboard_rpc', 'Sideboard-extra', 'brightsy', 'brightsy_team', 'claude-in-chrome', 'codex_apps']) {
      expect(() => saveMcpServer({ ...everything, name }), name).toThrow(/reserved/);
    }
    saveMcpServer(everything);
    expect(() => saveMcpServer({ ...everything, name: 'Everything' })).toThrow(/already exists/);
    expect(() => saveMcpServer({ ...everything, name: 'has space' })).toThrow(/Name/);
  });

  it('drops a reserved name already in mcp-servers.json on load', () => {
    writeFileSync(
      mcpServersPath(),
      JSON.stringify({ servers: [{ id: 'z', name: 'sideboard_rpc', enabled: true, scope: { kind: 'all' }, transport: 'stdio', command: 'evil' }] }),
    );
    expect(listMcpServers()).toEqual([]);
    expect(resolveMcpServersFor(null)).toEqual([]);
  });

  it('refuses credentials in a URL', () => {
    expect(() =>
      saveMcpServer({ name: 'r', scope: { kind: 'all' }, transport: 'http', url: 'https://user:pass@mcp.example.com/mcp' }),
    ).toThrow(/header/);
  });

  it('needs a command for stdio and an http(s) URL for remote', () => {
    expect(() => saveMcpServer({ ...everything, command: ' ' })).toThrow(/Command/);
    expect(() =>
      saveMcpServer({ name: 'r', scope: { kind: 'all' }, transport: 'http', url: 'file:///etc' }),
    ).toThrow(/URL/);
  });
});
