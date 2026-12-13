import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  listMcpServers,
  mcpServerSecretsPath,
  mcpServersPath,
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

  it('redacts stored values (and the bare bearer token) from an error', () => {
    const server = {
      id: 'x',
      name: 'r',
      transport: 'http' as const,
      url: 'https://x',
      headers: { Authorization: 'Bearer abcd-secret' },
    };
    expect(redactMcpSecrets('401 for Bearer abcd-secret / abcd-secret', server)).toBe(
      '401 for *** / ***',
    );
  });
});

describe('registered MCP servers: validation', () => {
  it('refuses Sideboard\'s own names and duplicates', () => {
    expect(() => saveMcpServer({ ...everything, name: 'sideboard' })).toThrow(/reserved/);
    expect(() => saveMcpServer({ ...everything, name: 'brightsy_team' })).toThrow(/reserved/);
    saveMcpServer(everything);
    expect(() => saveMcpServer({ ...everything, name: 'Everything' })).toThrow(/already exists/);
    expect(() => saveMcpServer({ ...everything, name: 'has space' })).toThrow(/Name/);
  });

  it('needs a command for stdio and an http(s) URL for remote', () => {
    expect(() => saveMcpServer({ ...everything, command: ' ' })).toThrow(/Command/);
    expect(() =>
      saveMcpServer({ name: 'r', scope: { kind: 'all' }, transport: 'http', url: 'file:///etc' }),
    ).toThrow(/URL/);
  });
});
