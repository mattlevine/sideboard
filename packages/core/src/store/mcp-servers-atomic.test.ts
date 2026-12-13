import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Fail the next `mcp-servers.json` write (the vault write before it lands). */
const failList = { next: false };

vi.mock('./private-file.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./private-file.js')>();
  return {
    ...orig,
    writePrivateFile: (path: string, contents: string) => {
      if (failList.next && path.endsWith('mcp-servers.json')) {
        failList.next = false;
        throw new Error('disk full');
      }
      orig.writePrivateFile(path, contents);
    },
  };
});

const { listMcpServers, mcpServerSecretsPath, resolveMcpServersFor, saveMcpServer } = await import('./mcp-servers.js');

let dir: string;
let repoA: string;
let repoB: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb-mcp-atomic-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', dir);
  vi.stubEnv('SIDEBOARD_SECRET_VAULT', 'plain');
  repoA = join(dir, 'alpha');
  repoB = join(dir, 'beta');
  for (const repo of [repoA, repoB]) mkdirSync(join(repo, '.git'), { recursive: true });
  writeFileSync(
    join(dir, 'workspaces.json'),
    JSON.stringify([
      { path: repoA, name: 'alpha', addedAt: '2026-12-01T00:00:00.000Z' },
      { path: repoB, name: 'beta', addedAt: '2026-12-01T00:00:00.000Z' },
    ]),
  );
  failList.next = false;
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('registered MCP servers: scope and values change together', () => {
  it('a failed list write after the vault write never gives the old project the new values', () => {
    const [saved] = saveMcpServer({
      name: 'docs',
      scope: { kind: 'project', repo: repoA },
      transport: 'stdio',
      command: 'npx',
      env: [{ key: 'TOKEN', value: 'alpha-token' }],
    });
    expect(resolveMcpServersFor(repoA)[0]!.env).toEqual({ TOKEN: 'alpha-token' });

    // Move to beta with beta's token; the list write fails after the vault write.
    failList.next = true;
    expect(() =>
      saveMcpServer({
        id: saved!.id,
        name: 'docs',
        scope: { kind: 'project', repo: repoB },
        transport: 'stdio',
        command: 'npx',
        env: [{ key: 'TOKEN', value: 'beta-token' }],
      }),
    ).toThrow(/disk full/);

    // Still the old version: alpha keeps alpha's token, beta gets nothing.
    expect(listMcpServers()[0]!.scope).toEqual({ kind: 'project', repo: repoA });
    expect(resolveMcpServersFor(repoA)[0]!.env).toEqual({ TOKEN: 'alpha-token' });
    expect(resolveMcpServersFor(repoB)).toEqual([]);

    // The retry commits both together, and the orphaned entry is pruned.
    saveMcpServer({
      id: saved!.id,
      name: 'docs',
      scope: { kind: 'project', repo: repoB },
      transport: 'stdio',
      command: 'npx',
      env: [{ key: 'TOKEN', value: 'beta-token' }],
    });
    expect(resolveMcpServersFor(repoA)).toEqual([]);
    expect(resolveMcpServersFor(repoB)[0]!.env).toEqual({ TOKEN: 'beta-token' });
    const vault = readFileSync(mcpServerSecretsPath(), 'utf8');
    expect(vault).toContain('beta-token');
    expect(vault).not.toContain('alpha-token');
  });
});
