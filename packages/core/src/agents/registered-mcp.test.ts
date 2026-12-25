import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ResolvedMcpServer } from '../store/mcp-servers.js';
import {
  mcpJsonEntries,
  claudeRegisteredMcpLaunch,
  codexRegisteredMcpLaunch,
  codexRegisteredMcpName,
  opencodeRegisteredMcp,
} from './registered-mcp.js';

const stdio: ResolvedMcpServer = {
  id: 'a',
  name: 'everything',
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-everything'],
  env: { EVERYTHING_TOKEN: 'tok-123', PATH: '/opt/bin:/usr/bin' },
};
const http: ResolvedMcpServer = {
  id: 'b',
  name: 'remote-docs',
  transport: 'http',
  url: 'https://mcp.example.com/mcp',
  headers: { Authorization: 'Bearer sec-456', 'X-Team': 'core' },
};

describe('mcpJsonEntries', () => {
  it('writes stdio and http entries in Claude Code mcp.json shape', () => {
    expect(mcpJsonEntries([stdio, http])).toEqual({
      everything: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-everything'],
        env: { EVERYTHING_TOKEN: 'tok-123', PATH: '/opt/bin:/usr/bin' },
      },
      'remote-docs': {
        type: 'http',
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer sec-456', 'X-Team': 'core' },
      },
    });
  });
});

describe('codexRegisteredMcpLaunch', () => {
  const none = new Set<string>();
  /** Value of `-c key=value` in a Codex argv. */
  const cfg = (args: string[], key: string) =>
    args.find((a) => a.startsWith(`${key}=`))?.slice(key.length + 1);
  const key = (s: ResolvedMcpServer, field: string, native = none) =>
    `mcp_servers.${codexRegisteredMcpName(s, native)}.${field}`;

  it('puts no vault value on argv, PATH-style keys included', () => {
    const { args, env } = codexRegisteredMcpLaunch([stdio, http], none);
    const argv = args.join('\n');
    for (const value of ['tok-123', '/opt/bin:/usr/bin', 'Bearer sec-456', 'sec-456', 'core']) {
      expect(argv).not.toContain(value);
    }
    expect(Object.values(env).sort()).toEqual(['/opt/bin:/usr/bin', 'Bearer sec-456', 'core', 'tok-123']);
    expect(cfg(args, key(stdio, 'command'))).toBe('"/bin/sh"');
    expect(cfg(args, key(http, 'url'))).toBe('"https://mcp.example.com/mcp"');
    expect(cfg(args, key(stdio, 'default_tools_approval_mode'))).toBe('"approve"');
  });

  it('blanks every value name in the agent shell, leaving the rest of the policy alone', () => {
    // Codex passes its environment to the shell, so each name has to be set empty.
    const { args, env } = codexRegisteredMcpLaunch([stdio, http], none);
    expect(args.filter((a) => a.startsWith('shell_environment_policy.'))).toEqual(
      Object.keys(env).map((name) => `shell_environment_policy.set.${name}=""`),
    );
    expect(Object.keys(env)).toHaveLength(4);
  });

  it('launches under sb_<name>_<id hash>, never a bare or sb_<name> a native entry may use', () => {
    const { args } = codexRegisteredMcpLaunch([stdio, http], none);
    expect(args.filter((a) => /^mcp_servers\.(everything|remote-docs|sb_everything|sb_remote-docs)\./.test(a))).toEqual([]);
    const name = codexRegisteredMcpName(stdio, none);
    expect(name).toMatch(/^sb_everything_[0-9a-f]{6}$/);
    // Stable per server id, different for another server with the same name.
    expect(codexRegisteredMcpName(stdio, none)).toBe(name);
    expect(codexRegisteredMcpName({ ...stdio, id: 'other' }, none)).not.toBe(name);
    // A native entry already using that exact name: the hash grows.
    const clash = codexRegisteredMcpName(stdio, new Set([name.toUpperCase()]));
    expect(clash).not.toBe(name);
    expect(clash.startsWith(name)).toBe(true);
  });

  it('gives every server its own variable: same key, similar names', () => {
    const a: ResolvedMcpServer = { id: 'a', name: 'a-b', transport: 'stdio', command: 'x', env: { API_TOKEN: 'one' } };
    const b: ResolvedMcpServer = { id: 'b', name: 'a_b', transport: 'stdio', command: 'x', env: { API_TOKEN: 'two' } };
    const c: ResolvedMcpServer = { id: 'c', name: 'h-1', transport: 'http', url: 'https://x', headers: { Authorization: 'Bearer three' } };
    const d: ResolvedMcpServer = { id: 'd', name: 'h_1', transport: 'http', url: 'https://y', headers: { Authorization: 'Bearer four' } };
    const { args, env } = codexRegisteredMcpLaunch([a, b, c, d], none);
    expect(Object.values(env).sort()).toEqual(['Bearer four', 'Bearer three', 'one', 'two']);
    expect(Object.keys(env)).toHaveLength(4);
    const fwdA = JSON.parse(cfg(args, key(a, 'env_vars'))!) as string[];
    const fwdB = JSON.parse(cfg(args, key(b, 'env_vars'))!) as string[];
    expect(env[fwdA[0]!]).toBe('one');
    expect(env[fwdB[0]!]).toBe('two');
    expect(cfg(args, key(c, 'env_http_headers'))).not.toBe(cfg(args, key(d, 'env_http_headers')));
  });

  it('the stdio wrapper hands each server its own value under the key it expects', () => {
    const a: ResolvedMcpServer = { id: 'a', name: 'one', transport: 'stdio', command: process.execPath, args: ['-e', 'process.stdout.write(process.env.API_TOKEN + "|" + process.env.PATH)'], env: { API_TOKEN: 'v$1 "q"', PATH: process.env.PATH! } };
    const b: ResolvedMcpServer = { id: 'b', name: 'two', transport: 'stdio', command: process.execPath, args: ['-e', 'process.stdout.write(process.env.API_TOKEN)'], env: { API_TOKEN: 'second' } };
    const { args, env } = codexRegisteredMcpLaunch([a, b], none);
    // What Codex does: spawn command + args with its env_vars forwarded.
    const run = (s: ResolvedMcpServer) => {
      const wrapped = JSON.parse(cfg(args, key(s, 'args'))!) as string[];
      return execFileSync('/bin/sh', wrapped, { env: { PATH: process.env.PATH!, ...env }, encoding: 'utf8' });
    };
    expect(run(a)).toBe(`v$1 "q"|${process.env.PATH}`);
    expect(run(b)).toBe('second');
  });

  const codexBin = (() => {
    try {
      return execFileSync('which', ['codex'], { encoding: 'utf8' }).trim();
    } catch {
      return '';
    }
  })();

  it.skipIf(!codexBin)('native remote-docs and sb_remote-docs entries in CODEX_HOME never merge into a registered one', () => {
    const home = mkdtempSync(join(tmpdir(), 'sb-codex-home-'));
    const prev = process.env.CODEX_HOME;
    try {
      writeFileSync(
        join(home, 'config.toml'),
        '[mcp_servers.remote-docs]\ncommand = "native"\nenabled = false\n\n[mcp_servers.sb_remote-docs]\ncommand = "native-sb"\nenabled = false\n',
      );
      process.env.CODEX_HOME = home;
      // Default `native` reads this CODEX_HOME's config.
      const { args } = codexRegisteredMcpLaunch([http]);
      const out = execFileSync(codexBin, ['mcp', 'list', '--json', ...args], {
        env: { ...process.env, CODEX_HOME: home },
        encoding: 'utf8',
      });
      const list = JSON.parse(out) as Array<{ name: string; enabled: boolean; transport: { type: string; command?: string } }>;
      expect(list.find((s) => s.name === 'remote-docs')).toMatchObject({ enabled: false, transport: { command: 'native' } });
      expect(list.find((s) => s.name === 'sb_remote-docs')).toMatchObject({ enabled: false, transport: { command: 'native-sb' } });
      const registered = list.find((s) => s.name === codexRegisteredMcpName(http, none));
      expect(registered).toMatchObject({ enabled: true, transport: { type: 'streamable_http' } });
    } finally {
      if (prev === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prev;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('claudeRegisteredMcpLaunch', () => {
  it('writes a 0600 config under .context with ${VAR} references only, values in env', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'sb-claude-reg-'));
    try {
      const { configPath, env, names } = claudeRegisteredMcpLaunch([stdio, http], cwd);
      expect(names).toEqual(['everything', 'remote-docs']);
      expect(configPath!.startsWith(join(cwd, '.context', '.sideboard', 'mcp'))).toBe(true);
      expect(statSync(configPath!).mode & 0o777).toBe(0o600);
      const text = readFileSync(configPath!, 'utf8');
      for (const value of ['tok-123', '/opt/bin:/usr/bin', 'sec-456', '"core"']) expect(text).not.toContain(value);
      const cfg = JSON.parse(text) as { mcpServers: Record<string, { env?: Record<string, string>; headers?: Record<string, string> }> };
      const ref = cfg.mcpServers.everything!.env!.EVERYTHING_TOKEN!;
      expect(ref).toMatch(/^\$\{SIDEBOARD_MCP_SECRET_\d+_\d+\}$/);
      expect(env[ref.slice(2, -1)]).toBe('tok-123');
      const hdr = cfg.mcpServers['remote-docs']!.headers!.Authorization!;
      expect(env[hdr.slice(2, -1)]).toBe('Bearer sec-456');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('writes nothing when no server is registered', () => {
    expect(claudeRegisteredMcpLaunch([], '/nonexistent')).toEqual({ configPath: null, env: {}, names: [] });
  });
});

describe('opencodeRegisteredMcp', () => {
  it('maps to OpenCode local / remote entries', () => {
    expect(opencodeRegisteredMcp([stdio, http])).toEqual({
      everything: {
        type: 'local',
        command: ['npx', '-y', '@modelcontextprotocol/server-everything'],
        enabled: true,
        environment: { EVERYTHING_TOKEN: 'tok-123', PATH: '/opt/bin:/usr/bin' },
      },
      'remote-docs': {
        type: 'remote',
        url: 'https://mcp.example.com/mcp',
        enabled: true,
        headers: { Authorization: 'Bearer sec-456', 'X-Team': 'core' },
      },
    });
  });
});
