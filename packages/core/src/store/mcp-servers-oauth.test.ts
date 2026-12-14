import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listMcpServers, mcpServerSecretsPath, mcpServersPath, removeMcpServer, saveMcpServer } from './mcp-servers.js';
import {
  clearMcpServerOAuth,
  markMcpServerNeedsSignIn,
  readMcpServerOAuth,
  writeMcpServerOAuth,
  type McpServerOAuthSecrets,
} from './mcp-servers-oauth.js';

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sb-mcp-oauth-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  vi.stubEnv('SIDEBOARD_SECRET_VAULT', 'plain');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

const URL_A = 'https://mcp.example.com/mcp';
const tokens = (n: number): McpServerOAuthSecrets => ({
  accessToken: `at-${n}`,
  refreshToken: `rt-${n}`,
  expiresAt: Date.now() + 3_600_000,
  client: { client_id: 'client-1' },
  authorizationServerUrl: 'https://as.example.com',
  resource: URL_A,
});

function add(): string {
  return saveMcpServer({ name: 'docs', scope: { kind: 'all' }, transport: 'http', url: URL_A })[0]!.id;
}
const vaultText = () => readFileSync(mcpServerSecretsPath(), 'utf8');
const get = (id: string) => listMcpServers().find((s) => s.id === id)!;

describe('registered MCP servers: OAuth sign-ins', () => {
  it('versions each write: the list points at the new entry, the old one is pruned', () => {
    const id = add();
    writeMcpServerOAuth(id, tokens(1), URL_A);
    const v1 = get(id).oauth!.version;
    writeMcpServerOAuth(id, tokens(2), URL_A);
    const v2 = get(id).oauth!.version;
    expect(v2).not.toBe(v1);
    expect(readMcpServerOAuth(get(id))!.accessToken).toBe('at-2');
    expect(vaultText()).not.toContain('at-1');
    expect(vaultText()).not.toContain(`#oauth@${v1}`);
    expect(readFileSync(mcpServersPath(), 'utf8')).not.toContain('at-2');
  });

  it('drops a result for a server whose URL changed or that was removed meanwhile', () => {
    const id = add();
    expect(writeMcpServerOAuth(id, tokens(1), 'https://other.example.com/mcp')).toBeNull();
    expect(get(id).oauth).toBeUndefined();
    removeMcpServer(id);
    expect(writeMcpServerOAuth(id, tokens(1), URL_A)).toBeNull();
  });

  it('keeps the sign-in across an edit of the same URL, and drops it for a new URL', () => {
    const id = add();
    writeMcpServerOAuth(id, tokens(1), URL_A);
    saveMcpServer({ id, name: 'docs2', scope: { kind: 'all' }, transport: 'http', url: URL_A });
    expect(readMcpServerOAuth(get(id))?.accessToken).toBe('at-1');
    saveMcpServer({ id, name: 'docs2', scope: { kind: 'all' }, transport: 'http', url: 'https://new.example.com/mcp' });
    expect(get(id).oauth).toBeUndefined();
    expect(vaultText()).not.toContain('at-1');
  });

  it('needs sign-in: state and Test status flip, the entry stays until Connect replaces it', () => {
    const id = add();
    writeMcpServerOAuth(id, tokens(1), URL_A);
    markMcpServerNeedsSignIn(id, 'Refresh failed: invalid_grant');
    expect(get(id).oauth).toMatchObject({ state: 'needs-auth', error: 'Refresh failed: invalid_grant' });
    expect(get(id).status).toMatchObject({ state: 'needs-auth' });
    writeMcpServerOAuth(id, tokens(2), URL_A);
    expect(get(id).oauth?.state).toBe('connected');
    expect(get(id).status).toBeUndefined();
  });

  it('Disconnect and Remove take the tokens out of the vault', () => {
    const id = add();
    writeMcpServerOAuth(id, tokens(1), URL_A);
    clearMcpServerOAuth(id);
    expect(get(id).oauth).toBeUndefined();
    expect(vaultText()).not.toContain('at-1');
    writeMcpServerOAuth(id, tokens(2), URL_A);
    removeMcpServer(id);
    expect(vaultText()).not.toContain('at-2');
  });
});
