import { mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isolatedStore } from '../agents/registered-mcp-fixtures.js';
import { loadAppSettings, saveAppSettings } from '../store/app-settings.js';
import { listMcpServers, saveMcpServer } from '../store/mcp-servers.js';
import { prepareCloudMcpGrant } from './mac-mcp.js';
import { exemptMcpHostsForTests } from './mcp-address.js';

/**
 * M1 (docs/system/self-hosted-cloud.md §23.4) for the second sign-in: the
 * server is public, but what it advertises or redirects to may not be.
 * `127.0.0.1` stands for a public host here; `localhost`, and a name the stub
 * resolver answers privately, are private.
 */

vi.mock('node:dns', async (original) => {
  const real = await original<typeof import('node:dns')>();
  const lookup = (host: string, options: never, callback: (e: null, a: unknown) => void) =>
    host === 'auth.corp.example.com' ? callback(null, [{ address: '10.20.30.40', family: 4 }]) : real.lookup(host, options, callback as never);
  return { ...real, default: { ...real, lookup }, lookup };
});

/** Which advertised address is private. */
type Hostile = 'none' | 'authorization_endpoint' | 'token_endpoint' | 'registration_endpoint' | 'named-token_endpoint' | 'metadata-redirect' | 'resource-metadata-redirect';

describe('M1: signing in to a server for the cloud', { timeout: 30_000 }, () => {
  let store: ReturnType<typeof isolatedStore>;
  let server: Server;
  let macDir: string;
  /** Every request, as `host path`. */
  let seen: string[];
  const prevEnv = { ...process.env };

  beforeEach(() => {
    exemptMcpHostsForTests(['127.0.0.1']);
    store = isolatedStore();
    macDir = join(store.dataDir, 'cloud');
    mkdirSync(macDir, { recursive: true });
    process.env.SIDEBOARD_APP_DATA = store.dataDir;
    process.env.SIDEBOARD_SECRET_VAULT = 'plain';
    const settings = loadAppSettings();
    saveAppSettings({ ...settings, advanced: { ...settings.advanced, cloudWorkspacesPreview: true } });
    seen = [];
  });

  afterEach(() => {
    server.closeAllConnections();
    server.close();
    for (const key of ['SIDEBOARD_APP_DATA', 'SIDEBOARD_SECRET_VAULT']) {
      if (prevEnv[key] === undefined) delete process.env[key];
      else process.env[key] = prevEnv[key];
    }
    store.cleanup();
  });

  async function upstream(hostile: Hostile) {
    let base = '';
    let local = '';
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', base);
      seen.push(`${req.headers.host!.split(':')[0]} ${url.pathname}`);
      const json = (status: number, body: unknown, headers: Record<string, string> = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
      const at = (name: string, path: string) => (hostile === name ? `${local}${path}` : hostile === `named-${name}` ? `https://auth.corp.example.com${path}` : `${base}${path}`);
      const resource = { resource: `${base}/mcp`, authorization_servers: [base] };
      if (url.pathname === '/mcp') return json(401, {}, { 'www-authenticate': `Bearer resource_metadata="${base}/prm"` });
      if (url.pathname === '/prm' || url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        return hostile === 'resource-metadata-redirect' ? res.writeHead(302, { location: `${local}/private-meta` }).end() : json(200, resource);
      }
      if (url.pathname.startsWith('/.well-known/') || url.pathname === '/private-meta') {
        if (hostile === 'metadata-redirect' && url.pathname !== '/private-meta') return res.writeHead(302, { location: `${local}/private-meta` }).end();
        return json(200, {
          issuer: base,
          authorization_endpoint: at('authorization_endpoint', '/authorize'),
          token_endpoint: at('token_endpoint', '/token'),
          registration_endpoint: at('registration_endpoint', '/register'),
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
        });
      }
      if (url.pathname === '/register') return json(201, { client_id: 'c1', redirect_uris: ['http://127.0.0.1/callback'] });
      if (url.pathname === '/token') return json(200, { access_token: 'made-up', token_type: 'Bearer' });
      return json(404, {});
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    base = `http://127.0.0.1:${port}`;
    local = `http://localhost:${port}`;
    saveMcpServer({ name: 'docs', scope: { kind: 'all' }, transport: 'http', url: `${base}/mcp` });
    return listMcpServers()[0]!.id;
  }

  const opened: string[] = [];
  /** The person approving in the browser: the redirect comes straight back with a code. */
  async function browser(url: string) {
    opened.push(url);
    const asked = new URL(url);
    void fetch(`${asked.searchParams.get('redirect_uri')}?code=made-up&state=${asked.searchParams.get('state')}`).catch(() => {});
  }
  const signIn = (id: string) => prepareCloudMcpGrant(id, { openUrl: browser, clientMetadataUrl: null, callbackPort: 0 }, macDir);
  beforeEach(() => void (opened.length = 0));

  it('signs in when every address is public', async () => {
    await signIn(await upstream('none'));
    expect([opened.length, seen.filter((s) => s.endsWith('/token')).length]).toEqual([1, 1]);
  });

  it.each(['authorization_endpoint', 'token_endpoint', 'registration_endpoint', 'named-token_endpoint'] as const)('opens no browser and sends nothing when the %s is private', async (hostile) => {
    const id = await upstream(hostile);
    await expect(signIn(id)).rejects.toThrow(/private/);
    expect(opened).toEqual([]);
    expect(seen.filter((s) => s.startsWith('localhost') || /\/(register|token|authorize)$/.test(s))).toEqual([]);
  });

  it.each(['metadata-redirect', 'resource-metadata-redirect'] as const)('follows no %s to a private address', async (hostile) => {
    const id = await upstream(hostile);
    await signIn(id).catch(() => undefined);
    expect(seen.filter((s) => s.startsWith('localhost'))).toEqual([]);
  });
});
