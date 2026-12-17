import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bootstrapKeyPair, generateOwnerSecret, generateSigningKeyPair } from '../cloud/keys.js';
import { signLogEntry, signOwnerBound } from '../cloud/revocation-log.js';
import { EDGE_CREDENTIAL_TTL_MS, hostInZone, verifyEdgeCredential } from '../edge/protocol.js';
import { RelayAccountStore } from './accounts.js';
import { RelayCloudStore } from './cloud-store.js';
import type { DnsProvider } from './dns-provider.js';
import { relayEdgeHttp, type EdgeSessionResponse } from './edge-http.js';
import { EdgeExpiry } from './edge-expiry.js';

/**
 * S3b relay PR (docs/system/self-hosted-cloud.md §16 S3b, §17.1): a `cloud`
 * device may hold its own `mcp_hosts` row and an edge session for it, keyed by
 * the cloud device and never shared with a Mac.
 */

const keys = generateKeyPairSync('ed25519');
const signingKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
});

async function stack() {
  const file = join(mkdtempSync(join(tmpdir(), 'sb-edge-cloud-')), 'accounts.sqlite');
  const accounts = new RelayAccountStore(file);
  const cloud = new RelayCloudStore(file);
  closers.push(() => accounts.close(), () => cloud.close());
  const records = new Map<string, string>();
  const dns: DnsProvider = { setTxt: async (n, v) => void records.set(n, v), clearTxt: async (n) => void records.delete(n) };
  const edgeExpiry = new EdgeExpiry();
  const handle = relayEdgeHttp({ zone: 'mcp.example.test', tunnelUrl: 'wss://edge.example.test/tunnel', signingKey, acmeDirectory: 'https://acme.example.test/dir', dns }, accounts, () => {}, cloud, edgeExpiry);
  const server: Server = createServer((req, res) => void handle(req, res).then((handled) => handled || res.writeHead(404).end()));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  closers.push(() => new Promise<void>((r) => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const account = accounts.signIn({ issuer: 'github', subject: 'u1', email: 'a@example.test', emailVerified: true });
  const mac = { accountToken: account.credential, deviceId: 'mac-1', deviceLabel: 'Studio', hostSecret: 'secret-1' };
  expect(accounts.authorizeHost(mac)).toMatchObject({ ok: true });
  const ownerSecret = generateOwnerSecret();
  const identity = generateSigningKeyPair();
  const enrolled = cloud.enroll(account.credential, 'My cloud', bootstrapKeyPair(ownerSecret).publicKey);
  if (!enrolled.ok) throw new Error(enrolled.message);
  const host = { deviceId: enrolled.deviceId, hostSecret: 'h'.repeat(43) };
  expect(cloud.register({ ...host, identityKey: identity.publicKey, enrollToken: enrolled.enrollToken })).toMatchObject({ ok: true });
  const session = (body: object) => fetch(`${base}/mcp-edge/session`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const txt = (method: 'PUT' | 'DELETE', credential: string, value?: string) =>
    fetch(`${base}/mcp-edge/acme-txt`, { method, headers: { authorization: `Bearer ${credential}` }, body: value ? JSON.stringify({ value }) : undefined });
  const mcpHostRows = () => (accounts as unknown as { db: { prepare(q: string): { all(): unknown[] } } }).db.prepare('SELECT device_id FROM mcp_hosts').all();
  return { accounts, cloud, mac, host, session, txt, records, mcpHostRows, ownerSecret, identity, edgeExpiry };
}

const DIGEST = 'Wq9H0w7d7mJ8w1mY8x0b4m6m2O2kq0rVwR9W1gQ8cHk';

describe('relay: a cloud host’s own assistant address (S3b)', () => {
  it('(s3b check 13) a fresh stack has no mcp_hosts row until the cloud host asks; then its own name, apart from the Mac’s', async () => {
    const s = await stack();
    expect(s.mcpHostRows()).toEqual([]);
    const res = await s.session(s.host);
    expect(res.status).toBe(200);
    const cloud = (await res.json()) as EdgeSessionResponse;
    expect(hostInZone(cloud.host, 'mcp.example.test')).toBe(cloud.host);
    expect(verifyEdgeCredential(publicKey, cloud.credential, 'tunnel')).toMatchObject({ host: cloud.host, deviceId: s.host.deviceId });
    const mac = (await (await s.session(s.mac)).json()) as EdgeSessionResponse;
    expect(mac.host).not.toBe(cloud.host);
    expect((await (await s.session(s.host)).json()) as EdgeSessionResponse).toMatchObject({ host: cloud.host });
    expect(s.mcpHostRows()).toHaveLength(2);
  });

  it('refuses a wrong host secret, an unknown cloud device, and a cloud device id with the account’s Mac credential', async () => {
    const s = await stack();
    expect((await s.session({ ...s.host, hostSecret: 'x'.repeat(43) })).status).toBe(401);
    expect((await s.session({ deviceId: 'cloud-unknown', hostSecret: s.host.hostSecret })).status).toBe(401);
    // A Mac's account token does not stand in for the cloud host's secret.
    expect((await s.session({ deviceId: s.host.deviceId, accountToken: s.mac.accountToken, hostSecret: s.mac.hostSecret })).status).toBe(401);
    expect(s.mcpHostRows()).toEqual([]);
  });

  it('(s3b check 5, partial: the relay half) the credential is good for its own name only: the TXT route writes only that name, the edge credential names only it', async () => {
    const s = await stack();
    const cloud = (await (await s.session(s.host)).json()) as EdgeSessionResponse;
    const mac = (await (await s.session(s.mac)).json()) as EdgeSessionResponse;
    expect((await s.txt('PUT', cloud.dnsCredential, DIGEST)).status).toBe(204);
    expect([...s.records.keys()]).toEqual([`_acme-challenge.${cloud.host}`]);
    // The tunnel credential is refused on the TXT route; the claims name exactly one host.
    expect((await s.txt('PUT', cloud.credential, DIGEST)).status).toBe(401);
    expect(verifyEdgeCredential(publicKey, cloud.credential)?.host).toBe(cloud.host);
    expect(verifyEdgeCredential(publicKey, cloud.credential)?.host).not.toBe(mac.host);
  });

  it('forgetting the cloud host frees its name at once; a new host gets a new random name', async () => {
    const s = await stack();
    const before = (await (await s.session(s.host)).json()) as EdgeSessionResponse;
    expect(s.cloud.forget(s.host.deviceId)).toBe(true);
    expect((await s.session(s.host)).status).toBe(401);
    expect(s.mcpHostRows()).toHaveLength(0);
    const again = s.cloud.enroll(s.mac.accountToken, 'Again', bootstrapKeyPair(generateOwnerSecret()).publicKey);
    if (!again.ok) throw new Error(again.message);
    const next = { deviceId: again.deviceId, hostSecret: 'k'.repeat(43) };
    expect(s.cloud.register({ ...next, identityKey: generateSigningKeyPair().publicKey, enrollToken: again.enrollToken })).toMatchObject({ ok: true });
    const after = (await (await s.session(next)).json()) as EdgeSessionResponse;
    expect(after.host).not.toBe(before.host);
  });

  it('(s3b check 3, relay half) a valid Lock in the relay’s log stops edge credentials at once, before any forget; hold does not', async () => {
    const s = await stack();
    // Hold (no device online, nothing locked): the host still gets its address.
    expect((await s.session(s.host)).status).toBe(200);
    const owner = generateSigningKeyPair();
    const bound = signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret: s.ownerSecret, host: s.identity.publicKey, counter: 1, time: 1 });
    expect(s.cloud.appendLog(s.host.deviceId, [bound])?.accepted).toEqual([bound.id]);
    expect((await s.session(s.host)).status).toBe(200);
    const lock = signLogEntry(owner.secretKey, { host: s.identity.publicKey, counter: 2, kind: 'lock', target: {}, time: 2 });
    expect(s.cloud.appendLog(s.host.deviceId, [lock])?.accepted).toEqual([lock.id]);
    // The device is still there (cloud_forget never ran), and the relay no longer vouches for its address.
    expect(s.cloud.device(s.host.deviceId)).not.toBeNull();
    const refused = await s.session(s.host);
    expect(refused.status).toBe(401);
    expect(((await refused.json()) as { error: string }).error).toMatch(/locked/);
  });

  it('revoking the account deletes the cloud host’s mcp_hosts row in the same transaction', async () => {
    const s = await stack();
    await s.session(s.host);
    await s.session(s.mac);
    expect(s.mcpHostRows()).toHaveLength(2);
    const accountId = s.cloud.device(s.host.deviceId)!.accountId;
    s.accounts.revokeAccount(accountId);
    expect(s.mcpHostRows()).toEqual([]);
  });

  it('(s3b check 3, relay half) the relay remembers the last edge credential’s expiry for a cloud host, which Lock reports', async () => {
    const s = await stack();
    expect(s.cloud.hasAssistantAddress(s.host.deviceId)).toBe(false);
    const issued = (await (await s.session(s.host)).json()) as EdgeSessionResponse;
    expect(s.cloud.hasAssistantAddress(s.host.deviceId)).toBe(true);
    expect(s.edgeExpiry.reachableUntil(s.host.deviceId)).toBe(issued.expiresAt);
    // A Mac's credential is not a cloud host's: nothing is recorded for it.
    await s.session(s.mac);
    expect(s.edgeExpiry.reachableUntil(s.mac.deviceId, Date.now() + EDGE_CREDENTIAL_TTL_MS)).toBeNull();
    // Once it has run out there is nothing left to report.
    expect(s.edgeExpiry.reachableUntil(s.host.deviceId, issued.expiresAt + 1)).toBeNull();
  });

  it('(s3b check 3, relay half) within one credential lifetime of a relay restart, a host with no record is unknown, not null; after it, null', () => {
    const startedAt = 1_000_000;
    const expiry = new EdgeExpiry(startedAt);
    // A credential issued before the restart may still be live: Lock must say "up to 10 minutes".
    expect(expiry.reachableUntil('cloud-a', startedAt + 1)).toBe('unknown');
    expect(expiry.reachableUntil('cloud-a', startedAt + EDGE_CREDENTIAL_TTL_MS - 1)).toBe('unknown');
    // Every credential from before the restart has run out.
    expect(expiry.reachableUntil('cloud-a', startedAt + EDGE_CREDENTIAL_TTL_MS)).toBeNull();
    // One issued after the restart is known exactly.
    expiry.note('cloud-b', startedAt + 5 * 60_000 + EDGE_CREDENTIAL_TTL_MS);
    expect(expiry.reachableUntil('cloud-b', startedAt + 6 * 60_000)).toBe(startedAt + 5 * 60_000 + EDGE_CREDENTIAL_TTL_MS);
  });

  it('a relay without a cloud store refuses cloud devices and still serves Macs', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'sb-edge-cloud-')), 'accounts.sqlite');
    const accounts = new RelayAccountStore(file);
    closers.push(() => accounts.close());
    const dns: DnsProvider = { setTxt: async () => {}, clearTxt: async () => {} };
    const handle = relayEdgeHttp({ zone: 'mcp.example.test', tunnelUrl: 'wss://e/tunnel', signingKey, acmeDirectory: 'https://a/dir', dns }, accounts);
    const server = createServer((req, res) => void handle(req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp-edge/session`, { method: 'POST', body: JSON.stringify({ deviceId: 'cloud-abc', hostSecret: 'h'.repeat(43) }) });
    expect(res.status).toBe(401);
  });
});
