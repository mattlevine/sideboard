import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

/**
 * The MCP server starts and answers when secrets.json will not open (wrong
 * key, or a Keychain that times out), and leaves the file as it was.
 */
let dir: string;
let secretsPath: string;
let sealed: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sb-mcp-locked-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', dir);
  vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(dir, 'cloud'));
  vi.stubEnv('SIDEBOARD_MCP_PROFILE', 'worktree');
  vi.stubEnv('SIDEBOARD_THREAD_ID', 'wt-1');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.resetModules();
  const { sealJsonWithKey } = await import('../store/secure-file.js');
  secretsPath = join(dir, 'secrets.json');
  sealed = sealJsonWithKey({ githubPat: 'ghp_keep', environment: { KEEP: '1' } }, randomBytes(32));
  writeFileSync(secretsPath, sealed, { mode: 0o600 });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function connect(): Promise<Client> {
  const { createSideboardMcpServer } = await import('./server.js');
  const server = await createSideboardMcpServer();
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  return client;
}

describe('MCP server over an unreadable vault', () => {
  it('starts and serves tools with the wrong vault key', async () => {
    vi.stubEnv('SIDEBOARD_VAULT_KEY', randomBytes(32).toString('hex'));
    const client = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('list_env');
    const res = await client.callTool({ name: 'list_env', arguments: {} });
    expect(res.isError).toBeFalsy();
    await client.close();
    expect(readFileSync(secretsPath, 'utf8')).toBe(sealed);
  }, 60_000);

  it('starts without hanging when the Keychain read times out', async () => {
    const { setVaultKeychainForTests } = await import('../store/secure-file.js');
    let reads = 0;
    setVaultKeychainForTests({
      read: () => {
        reads += 1;
        return { status: 'error', message: 'Keychain read failed: timed out (SIGTERM)' };
      },
      create: () => {
        throw new Error('must not create');
      },
      replace: () => {
        throw new Error('must not replace');
      },
    });
    const client = await connect();
    const res = await client.callTool({ name: 'list_env', arguments: {} });
    expect(res.isError).toBeFalsy();
    await client.close();
    // One timed-out read covers the whole start, not one per settings read.
    expect(reads).toBe(1);
    expect(readFileSync(secretsPath, 'utf8')).toBe(sealed);
    setVaultKeychainForTests(null);
  }, 60_000);
});
