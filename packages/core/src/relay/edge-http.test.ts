import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hostInZone, verifyEdgeCredential } from '../edge/protocol.js';
import { RelayAccountStore } from './accounts.js';
import type { DnsProvider } from './dns-provider.js';
import { relayEdgeHttp, TXT_PER_HOUR, type EdgeSessionResponse, type RelayEdgeConfig } from './edge-http.js';

const keys = generateKeyPairSync('ed25519');
const signingKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

let server: Server | null = null;
let store: RelayAccountStore | null = null;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  store?.close();
  server = null;
  store = null;
});

async function relay(opts: { dnsDelayMs?: number } = {}) {
  store = new RelayAccountStore(join(mkdtempSync(join(tmpdir(), 'sb-edge-relay-')), 'accounts.sqlite'));
  const records = new Map<string, string>();
  const dns: DnsProvider = {
    setTxt: async (name, value) => {
      await new Promise((r) => setTimeout(r, opts.dnsDelayMs ?? 0));
      records.set(name, value);
    },
    clearTxt: async (name) => void records.delete(name),
  };
  const cfg: RelayEdgeConfig = { zone: 'mcp.example.test', tunnelUrl: 'wss://edge.example.test/tunnel', signingKey, acmeDirectory: 'https://acme.example.test/dir', dns };
  const s = store;
  const handle = relayEdgeHttp(cfg, s, () => {});
  server = createServer((req, res) => void handle(req, res).then((handled) => handled || res.writeHead(404).end()));
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const account = store.signIn({ issuer: 'github', subject: 'u1', email: 'a@example.test', emailVerified: true });
  const mac = { accountToken: account.credential, deviceId: 'mac-1', deviceLabel: 'Studio', hostSecret: 'secret-1' };
  // Enrolling is the phone/desktop sign-in (host_register); the session route only verifies.
  expect(store.authorizeHost(mac)).toMatchObject({ ok: true });
  const session = (body: object) =>
    fetch(`${base}/mcp-edge/session`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const txt = (method: 'PUT' | 'DELETE', credential: string, value?: string) =>
    fetch(`${base}/mcp-edge/acme-txt`, { method, headers: { authorization: `Bearer ${credential}` }, body: value ? JSON.stringify({ value }) : undefined });
  return { records, mac, session, txt };
}

const DIGEST = 'Wq9H0w7d7mJ8w1mY8x0b4m6m2O2kq0rVwR9W1gQ8cHk';

describe('relay MCP edge endpoints', () => {
  it('gives a signed-in Mac a stable hostname in the zone and a credential the edge accepts', async () => {
    const r = await relay();
    const first = (await (await r.session(r.mac)).json()) as EdgeSessionResponse;
    expect(hostInZone(first.host, 'mcp.example.test')).toBe(first.host);
    expect(first.mcpUrl).toBe(`https://${first.host}/mcp`);
    expect(verifyEdgeCredential(publicKey, first.credential)).toMatchObject({ host: first.host, deviceId: 'mac-1' });
    const again = (await (await r.session(r.mac)).json()) as EdgeSessionResponse;
    expect(again.host).toBe(first.host);
  });

  it('refuses a wrong host secret, no sign-in, or a Mac that never enrolled, and enrolls nothing', async () => {
    const r = await relay();
    await r.session(r.mac);
    expect((await r.session({ ...r.mac, hostSecret: 'other' })).status).toBe(401);
    expect((await r.session({ ...r.mac, accountToken: '' })).status).toBe(401);
    expect((await r.session({ ...r.mac, deviceId: 'mac-new', hostSecret: 'secret-new' })).status).toBe(401);
    expect(store!.listMacs(r.mac.accountToken)?.map((m) => m.deviceId)).toEqual(['mac-1']);
  });

  it('lets a Mac set and clear only its own _acme-challenge record', async () => {
    const r = await relay();
    const s = (await (await r.session(r.mac)).json()) as EdgeSessionResponse;
    expect((await r.txt('PUT', s.dnsCredential, DIGEST)).status).toBe(204);
    expect(r.records.get(`_acme-challenge.${s.host}`)).toBe(DIGEST);
    expect((await r.txt('PUT', s.dnsCredential, 'not a digest!')).status).toBe(400);
    expect((await r.txt('PUT', 'forged.token', DIGEST)).status).toBe(401);
    expect((await r.txt('DELETE', s.dnsCredential)).status).toBe(204);
    expect(r.records.size).toBe(0);
  });

  it('refuses the tunnel credential on the TXT route, so the edge cannot get a certificate', async () => {
    const r = await relay();
    const s = (await (await r.session(r.mac)).json()) as EdgeSessionResponse;
    expect((await r.txt('PUT', s.credential, DIGEST)).status).toBe(401);
    expect((await r.txt('DELETE', s.credential)).status).toBe(401);
    expect(r.records.size).toBe(0);
    // And the other way: the DNS credential is not a tunnel credential.
    expect(verifyEdgeCredential(publicKey, s.dnsCredential, 'tunnel')).toBeNull();
    expect(verifyEdgeCredential(publicKey, s.dnsCredential, 'dns')).toMatchObject({ host: s.host });
  });

  it('caps DNS writes per Mac, counting DELETE too', async () => {
    const r = await relay();
    const s = (await (await r.session(r.mac)).json()) as EdgeSessionResponse;
    for (let i = 0; i < TXT_PER_HOUR / 2; i += 1) {
      expect((await r.txt('PUT', s.dnsCredential, DIGEST)).status).toBe(204);
      expect((await r.txt('DELETE', s.dnsCredential)).status).toBe(204);
    }
    expect((await r.txt('PUT', s.dnsCredential, DIGEST)).status).toBe(429);
    expect((await r.txt('DELETE', s.dnsCredential)).status).toBe(429);
  });

  it('holds the cap under concurrent PUTs while the DNS provider is slow', async () => {
    const r = await relay({ dnsDelayMs: 100 });
    const s = (await (await r.session(r.mac)).json()) as EdgeSessionResponse;
    const statuses = await Promise.all(Array.from({ length: TXT_PER_HOUR + 10 }, () => r.txt('PUT', s.dnsCredential, DIGEST).then((res) => res.status)));
    expect(statuses.filter((x) => x === 204)).toHaveLength(TXT_PER_HOUR);
    expect(statuses.filter((x) => x === 429)).toHaveLength(10);
  });

  it('keeps a forgotten Mac forgotten: no session until it signs in again, then a new hostname', async () => {
    const r = await relay();
    const before = (await (await r.session(r.mac)).json()) as EdgeSessionResponse;
    expect(store!.forgetMac(r.mac.accountToken, r.mac.deviceId)).toEqual({ ok: true });
    expect((await r.session(r.mac)).status).toBe(401);
    expect((await r.session(r.mac)).status).toBe(401);
    expect(store!.listMacs(r.mac.accountToken)).toEqual([]);
    // Signing in again (host_register) enrolls it; the freed name is not reused.
    expect(store!.authorizeHost(r.mac)).toMatchObject({ ok: true });
    const after = (await (await r.session(r.mac)).json()) as EdgeSessionResponse;
    expect(after.host).not.toBe(before.host);
  });
});
