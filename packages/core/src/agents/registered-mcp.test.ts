import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ResolvedMcpServer } from '../store/mcp-servers.js';
import {
  mcpJsonEntries,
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
  /** Value of `-c key=value` in a Codex argv. */
  const cfg = (args: string[], key: string) =>
    args.find((a) => a.startsWith(`${key}=`))?.slice(key.length + 1);

  it('puts no vault value on argv, PATH-style keys included', () => {
    const { args, env } = codexRegisteredMcpLaunch([stdio, http]);
    const argv = args.join('\n');
    for (const value of ['tok-123', '/opt/bin:/usr/bin', 'Bearer sec-456', 'sec-456', 'core']) {
      expect(argv).not.toContain(value);
    }
    expect(Object.values(env).sort()).toEqual(['/opt/bin:/usr/bin', 'Bearer sec-456', 'core', 'tok-123']);
    expect(cfg(args, 'mcp_servers.sb_everything.command')).toBe('"/bin/sh"');
    expect(cfg(args, 'mcp_servers.sb_remote-docs.url')).toBe('"https://mcp.example.com/mcp"');
    expect(cfg(args, 'mcp_servers.sb_everything.default_tools_approval_mode')).toBe('"approve"');
  });

  it('launches under sb_<name>, never the bare name a native entry may use', () => {
    const { args } = codexRegisteredMcpLaunch([stdio, http]);
    expect(args.filter((a) => /^mcp_servers\.(everything|remote-docs)\./.test(a))).toEqual([]);
    expect(codexRegisteredMcpName('everything')).toBe('sb_everything');
  });

  it('gives every server its own variable: same key, similar names', () => {
    const a: ResolvedMcpServer = { id: 'a', name: 'a-b', transport: 'stdio', command: 'x', env: { API_TOKEN: 'one' } };
    const b: ResolvedMcpServer = { id: 'b', name: 'a_b', transport: 'stdio', command: 'x', env: { API_TOKEN: 'two' } };
    const c: ResolvedMcpServer = { id: 'c', name: 'h-1', transport: 'http', url: 'https://x', headers: { Authorization: 'Bearer three' } };
    const d: ResolvedMcpServer = { id: 'd', name: 'h_1', transport: 'http', url: 'https://y', headers: { Authorization: 'Bearer four' } };
    const { args, env } = codexRegisteredMcpLaunch([a, b, c, d]);
    expect(Object.values(env).sort()).toEqual(['Bearer four', 'Bearer three', 'one', 'two']);
    expect(Object.keys(env)).toHaveLength(4);
    const fwdA = JSON.parse(cfg(args, 'mcp_servers.sb_a-b.env_vars')!) as string[];
    const fwdB = JSON.parse(cfg(args, 'mcp_servers.sb_a_b.env_vars')!) as string[];
    expect(env[fwdA[0]!]).toBe('one');
    expect(env[fwdB[0]!]).toBe('two');
    expect(cfg(args, 'mcp_servers.sb_h-1.env_http_headers')).not.toBe(cfg(args, 'mcp_servers.sb_h_1.env_http_headers'));
  });

  it('the stdio wrapper hands each server its own value under the key it expects', () => {
    const a: ResolvedMcpServer = { id: 'a', name: 'one', transport: 'stdio', command: process.execPath, args: ['-e', 'process.stdout.write(process.env.API_TOKEN + "|" + process.env.PATH)'], env: { API_TOKEN: 'v$1 "q"', PATH: process.env.PATH! } };
    const b: ResolvedMcpServer = { id: 'b', name: 'two', transport: 'stdio', command: process.execPath, args: ['-e', 'process.stdout.write(process.env.API_TOKEN)'], env: { API_TOKEN: 'second' } };
    const { args, env } = codexRegisteredMcpLaunch([a, b]);
    // What Codex does: spawn command + args with its env_vars forwarded.
    const run = (name: string) => {
      const wrapped = JSON.parse(cfg(args, `mcp_servers.sb_${name}.args`)!) as string[];
      return execFileSync('/bin/sh', wrapped, { env: { PATH: process.env.PATH!, ...env }, encoding: 'utf8' });
    };
    expect(run('one')).toBe(`v$1 "q"|${process.env.PATH}`);
    expect(run('two')).toBe('second');
  });

  const codexBin = (() => {
    try {
      return execFileSync('which', ['codex'], { encoding: 'utf8' }).trim();
    } catch {
      return '';
    }
  })();

  it.skipIf(!codexBin)('a same-name native entry in CODEX_HOME never merges into a registered one', () => {
    const home = mkdtempSync(join(tmpdir(), 'sb-codex-home-'));
    try {
      writeFileSync(
        join(home, 'config.toml'),
        '[mcp_servers.remote-docs]\ncommand = "native"\nenabled = false\n',
      );
      const { args } = codexRegisteredMcpLaunch([http]);
      const out = execFileSync(codexBin, ['mcp', 'list', '--json', ...args], {
        env: { ...process.env, CODEX_HOME: home },
        encoding: 'utf8',
      });
      const list = JSON.parse(out) as Array<{ name: string; enabled: boolean; transport: { type: string; command?: string } }>;
      const native = list.find((s) => s.name === 'remote-docs');
      const registered = list.find((s) => s.name === 'sb_remote-docs');
      expect(native).toMatchObject({ enabled: false, transport: { type: 'stdio', command: 'native' } });
      expect(registered).toMatchObject({ enabled: true, transport: { type: 'streamable_http' } });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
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
