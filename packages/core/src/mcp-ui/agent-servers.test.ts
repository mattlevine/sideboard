import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentMcpServerEntries,
  codexEntriesFromToml,
  cursorEntriesFromJson,
  opencodeEntriesFromJson,
  parseJsonc,
} from './agent-servers.js';
import { parseMcpServerLaunch } from './meta.js';

describe('codexEntriesFromToml', () => {
  it('reads stdio and HTTP servers, skipping disabled and Sideboard ones', () => {
    const entries = codexEntriesFromToml(
      `
[mcp_servers.scholar]
command = "npx"
args = ["-y", "scholar-mcp"]
env = { SCHOLAR_KEY = "k" }

[mcp_servers.remote]
url = "https://mcp.example.com/mcp"
bearer_token_env_var = "REMOTE_TOKEN"
http_headers = { "X-Team" = "a" }

[mcp_servers.off]
command = "nope"
enabled = false

[mcp_servers.sideboard]
command = "node"
`,
      { REMOTE_TOKEN: 'secret' },
    );
    expect(Object.keys(entries).sort()).toEqual(['remote', 'scholar']);
    expect(parseMcpServerLaunch(entries.scholar!)).toEqual({
      kind: 'stdio',
      command: 'npx',
      args: ['-y', 'scholar-mcp'],
      env: { SCHOLAR_KEY: 'k' },
    });
    expect(parseMcpServerLaunch(entries.remote!)).toEqual({
      kind: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: { 'X-Team': 'a', Authorization: 'Bearer secret' },
    });
  });

  it('returns nothing for invalid TOML', () => {
    expect(codexEntriesFromToml('[[[')).toEqual({});
  });
});

describe('cursorEntriesFromJson', () => {
  it('interpolates Cursor variables', () => {
    const entries = cursorEntriesFromJson(
      {
        mcpServers: {
          local: { command: '${userHome}/bin/mcp', args: ['${workspaceFolder}'] },
          remote: { url: 'https://x.example/mcp', headers: { A: 'b' } },
          off: { command: 'x', disabled: true },
        },
      },
      '/home/me',
      '/repo/wt',
    );
    expect(entries.local).toEqual({ command: '/home/me/bin/mcp', args: ['/repo/wt'] });
    expect(entries.remote).toEqual({ type: 'http', url: 'https://x.example/mcp', headers: { A: 'b' } });
    expect(entries.off).toBeUndefined();
  });

  it('resolves ${env:NAME} from the env it is given', () => {
    const entries = cursorEntriesFromJson(
      { mcpServers: { remote: { url: 'https://x.example/mcp', headers: { Authorization: 'Bearer ${env:X_TOKEN}' } } } },
      '/home/me',
      '/repo/wt',
      { X_TOKEN: 'from-settings' },
    );
    expect(entries.remote?.headers).toEqual({ Authorization: 'Bearer from-settings' });
  });
});

describe('opencodeEntriesFromJson', () => {
  it('reads local and remote servers from JSONC', () => {
    const raw = parseJsonc(`{
      // comment
      "mcp": {
        "dice": { "type": "local", "command": ["node", "dice.js"], "environment": { "A": "1" } },
        "remote": { "type": "remote", "url": "https://r.example/mcp", /* inline */ },
        "off": { "type": "local", "command": ["x"], "enabled": false },
      },
    }`);
    expect(opencodeEntriesFromJson(raw)).toEqual({
      dice: { command: 'node', args: ['dice.js'], env: { A: '1' } },
      remote: { type: 'http', url: 'https://r.example/mcp' },
    });
  });

  it('resolves {env:NAME} from the env it is given', () => {
    const raw = { mcp: { remote: { type: 'remote', url: 'https://r.example/{env:R_PATH}', headers: { K: '{env:R_KEY}' } } } };
    expect(opencodeEntriesFromJson(raw, { R_PATH: 'mcp', R_KEY: 'k1' })).toEqual({
      remote: { type: 'http', url: 'https://r.example/mcp', headers: { K: 'k1' } },
    });
  });

  it('keeps comment markers inside strings', () => {
    expect(parseJsonc('{"url": "https://a.example//x"}')).toEqual({ url: 'https://a.example//x' });
  });
});

describe('agentMcpServerEntries', () => {
  let home = '';
  afterEach(() => {
    if (home) rmSync(home, { recursive: true, force: true });
  });

  it('lets a project config override the user config', () => {
    home = mkdtempSync(join(tmpdir(), 'sideboard-agent-servers-'));
    const project = join(home, 'repo');
    mkdirSync(join(home, '.cursor'), { recursive: true });
    mkdirSync(join(project, '.cursor'), { recursive: true });
    writeFileSync(
      join(home, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { dice: { command: 'user-dice' }, keep: { command: 'k' } } }),
    );
    writeFileSync(
      join(project, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { dice: { command: 'project-dice' } } }),
    );
    const entries = agentMcpServerEntries('cursor', [project], home, {});
    expect(entries.dice?.command).toBe('project-dice');
    expect(entries.keep?.command).toBe('k');
  });
});

describe("an MCP card's env follows its worktree's project", () => {
  const prev = { data: process.env.SIDEBOARD_APP_DATA, vault: process.env.SIDEBOARD_SECRET_VAULT };
  let root: string;

  afterEach(() => {
    process.env.SIDEBOARD_APP_DATA = prev.data;
    process.env.SIDEBOARD_SECRET_VAULT = prev.vault;
    if (prev.data === undefined) delete process.env.SIDEBOARD_APP_DATA;
    if (prev.vault === undefined) delete process.env.SIDEBOARD_SECRET_VAULT;
    rmSync(root, { recursive: true, force: true });
  });

  it("resolves bearer_token_env_var from that project's saved keys only", async () => {
    root = mkdtempSync(join(tmpdir(), 'sideboard-card-env-'));
    process.env.SIDEBOARD_APP_DATA = join(root, 'data');
    process.env.SIDEBOARD_SECRET_VAULT = 'plain';
    const [alpha, beta] = ['alpha', 'beta'].map((name) => join(root, name));
    for (const dir of [alpha!, beta!, join(root, 'data'), join(root, '.codex')]) mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(root, 'data', 'workspaces.json'),
      JSON.stringify([
        { path: alpha, name: 'alpha', addedAt: 'x' },
        { path: beta, name: 'beta', addedAt: 'x' },
      ]),
    );
    const { updateAppEnvironment } = await import('../store/app-settings.js');
    updateAppEnvironment({ ALPHA_TEST: 'dummy-a' });
    writeFileSync(
      join(root, '.codex', 'config.toml'),
      '[mcp_servers.remote]\nurl = "https://mcp.example.com/mcp"\nbearer_token_env_var = "ALPHA_TEST"\n',
    );
    const auth = (dir: string) =>
      (agentMcpServerEntries('codex', [dir], root).remote?.headers as Record<string, string> | undefined)
        ?.Authorization;
    expect(auth(alpha!)).toBe('Bearer dummy-a');
    expect(auth(beta!)).toBeUndefined();
  });
});

