import { generateKeyPairSync } from 'node:crypto';
import { connect as tcpConnect } from 'node:net';
import { connect, createSecureContext, TLSSocket } from 'node:tls';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { startMcpHttpServer, type McpHttpHandle } from '../mcp/http/http-server.js';
import { hostInZone, signEdgeCredential, verifyEdgeCredential, decodeFrame, encodeFrame, FRAME_CREDENTIAL, FRAME_DATA } from './protocol.js';
import { startEdgeServer, type EdgeHandle } from './server.js';
import { parseProxyV1, parseSni } from './sni.js';
import { connectEdgeTunnel, type TunnelHandle } from './tunnel-client.js';
import { clientHello, hasOpenssl, selfSignedCert, until } from './test-support.js';

const ZONE = 'mcp.localhost';
const HOST = `m-abcdefghjkmn.${ZONE}`;
const keys = generateKeyPairSync('ed25519');
const relayPrivate = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const relayPublic = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const credential = (host = HOST, exp = Date.now() + 60_000, deviceId = 'd1') => signEdgeCredential(relayPrivate, { host, deviceId, exp });

let cert = '';
let key = '';

beforeAll(() => {
  // The Mac's certificate for this test (the real one comes from ACME). The edge never gets it.
  if (hasOpenssl) ({ key, cert } = selfSignedCert(HOST));
});

/** One HTTPS request through the edge: raw TLS to the edge's port, trusting only the Mac's certificate. */
async function httpsVia(port: number, path: string, init: { method?: string; body?: string; host?: string } = {}) {
  return new Promise<{ status: number; headers: string; body: string; peerCertCN: string }>((resolve, reject) => {
    const sock = connect({ host: '::1', port, servername: init.host ?? HOST, ca: cert });
    let raw = '';
    let peerCertCN = '';
    sock.on('secureConnect', () => {
      peerCertCN = String((sock.getPeerCertificate() as { subject?: { CN?: string } }).subject?.CN ?? '');
      const body = init.body ?? '';
      sock.write(
        `${init.method ?? 'GET'} ${path} HTTP/1.0\r\nHost: ${HOST}:${port}\r\nContent-Type: application/json\r\n` +
          `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
    });
    sock.on('data', (d) => (raw += d.toString()));
    sock.on('end', () => {
      const [head, ...rest] = raw.split('\r\n\r\n');
      resolve({
        status: Number(head!.split(' ')[1]),
        headers: head!,
        body: rest.join('\r\n\r\n'),
        peerCertCN,
      });
    });
    sock.on('error', reject);
  });
}

let edge: EdgeHandle | null = null;
let mac: McpHttpHandle | null = null;
let tunnel: TunnelHandle | null = null;
afterEach(async () => {
  tunnel?.close();
  await mac?.close();
  await edge?.close();
  edge = mac = tunnel = null;
});

describe('edge protocol', () => {
  it('reads SNI from a real ClientHello, also when it arrives in pieces', async () => {
    const hello = await clientHello(HOST);
    expect(parseSni(hello)).toEqual({ status: 'ok', host: HOST });
    expect(parseSni(hello.subarray(0, 20))).toEqual({ status: 'need-more' });
    expect(parseSni(Buffer.from('GET / HTTP/1.1\r\n')).status).toBe('invalid');
  });

  it('reads a PROXY v1 header for the client address and keeps the bytes after it', () => {
    const hello = Buffer.from([0x16, 0x03, 0x01]);
    const ok = parseProxyV1(Buffer.concat([Buffer.from('PROXY TCP4 203.0.113.7 10.0.0.1 51234 443\r\n'), hello]));
    expect(ok).toMatchObject({ status: 'ok', source: '203.0.113.7' });
    expect(ok.status === 'ok' && ok.rest.equals(hello)).toBe(true);
    expect(parseProxyV1(Buffer.from('PROXY UNKNOWN\r\n'))).toMatchObject({ status: 'ok', source: undefined });
    expect(parseProxyV1(Buffer.from('PROXY TCP6 2001:db8::1'))).toEqual({ status: 'need-more' });
    expect(parseProxyV1(Buffer.from([0x16, 0x03, 0x01, 0x00]))).toEqual({ status: 'invalid' });
    expect(parseProxyV1(Buffer.from(`PROXY ${'x'.repeat(120)}`))).toEqual({ status: 'invalid' });
  });

  it('accepts only its own zone and the m-<12 base32> shape', () => {
    expect(hostInZone(HOST.toUpperCase(), ZONE)).toBe(HOST);
    expect(hostInZone(`x.${HOST}`, ZONE)).toBeNull();
    expect(hostInZone(`m-abc.${ZONE}`, ZONE)).toBeNull();
    expect(hostInZone(`m-abcdefghjkmn.evil.localhost`, ZONE)).toBeNull();
  });

  it('signs credentials the edge can check, and refuses expired, tampered, or foreign ones', () => {
    const token = credential();
    expect(verifyEdgeCredential(relayPublic, token)?.host).toBe(HOST);
    expect(verifyEdgeCredential(relayPublic, credential(HOST, Date.now() - 1))).toBeNull();
    const [body, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ host: `m-zzzzzzzzzzzz.${ZONE}`, deviceId: 'd1', exp: Date.now() + 60_000, aud: 'sideboard-mcp-edge' })).toString('base64url');
    expect(verifyEdgeCredential(relayPublic, `${forged}.${sig}`)).toBeNull();
    const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(verifyEdgeCredential(other, `${body}.${sig}`)).toBeNull();
    expect(decodeFrame(encodeFrame(FRAME_DATA, 7, Buffer.from('x')))).toMatchObject({ type: FRAME_DATA, stream: 7 });
  });
});

describe.skipIf(!hasOpenssl)('edge → tunnel → Mac', () => {
  async function stack(opts: { openTimeoutMs?: number } = {}) {
    const seen: Buffer[] = [];
    edge = await startEdgeServer({
      zone: ZONE,
      relayPublicKey: relayPublic,
      host: '::1',
      openTimeoutMs: opts.openTimeoutMs ?? 1000,
      onBytes: (_host, _dir, chunk) => seen.push(Buffer.from(chunk)),
    });
    // A minimal MCP server stand-in: the routes before /mcp's tools are the real ones.
    mac = await startMcpHttpServer({ createMcpServer: async () => { throw new Error('not used'); } });
    mac.setPublicOrigin(`https://${HOST}:${edge.tlsPort}`);
    const context = createSecureContext({ key, cert });
    const m = mac;
    tunnel = connectEdgeTunnel({
      url: `ws://[::1]:${edge.tunnelPort}/tunnel`,
      credential: () => credential(),
      onStream: (raw) => m.acceptConnection(new TLSSocket(raw, { isServer: true, secureContext: context })),
    });
    const e = edge;
    await until(() => e.tunnelHosts().includes(HOST));
    return { seen };
  }

  it('serves the public origin with TLS ending on the Mac, and the edge sees only TLS records', async () => {
    const { seen } = await stack();
    const prm = await httpsVia(edge!.tlsPort, '/.well-known/oauth-protected-resource/mcp');
    expect(prm.status).toBe(200);
    expect(prm.peerCertCN).toBe(HOST);
    expect(JSON.parse(prm.body)).toMatchObject({ resource: `https://${HOST}:${edge!.tlsPort}/mcp` });
    const unauth = await httpsVia(edge!.tlsPort, '/mcp', { method: 'POST', body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
    expect(unauth.status).toBe(401);
    expect(unauth.headers).toContain(`resource_metadata="https://${HOST}:${edge!.tlsPort}/.well-known/oauth-protected-resource/mcp"`);

    const all = Buffer.concat(seen);
    for (const plain of ['HTTP/1.', 'tools/list', 'resource_metadata', 'oauth-protected-resource', 'jsonrpc']) {
      expect(all.includes(Buffer.from(plain))).toBe(false);
    }
    // Every forwarded chunk stream is TLS records: content types 20–23 with a 0x03 version byte.
    for (const chunk of seen) expect([0x14, 0x15, 0x16, 0x17]).toContain(chunk[0]);
  }, 20_000);

  it('fails fast with a TLS alert when the Mac is offline', async () => {
    await stack();
    tunnel!.close();
    await until(() => edge!.tunnelHosts().length === 0);
    const started = Date.now();
    await expect(httpsVia(edge!.tlsPort, '/mcp')).rejects.toThrow(/unrecognized name|alert|ECONNRESET|socket hang up/i);
    expect(Date.now() - started).toBeLessThan(1000);
  }, 20_000);

  it('drops a tunnel that stops answering (an asleep Mac) after the open timeout', async () => {
    edge = await startEdgeServer({ zone: ZONE, relayPublicKey: relayPublic, host: '::1', openTimeoutMs: 300 });
    // A tunnel that authenticates and then never answers OPEN: what a sleeping Mac's half-open socket looks like.
    const ws = new WebSocket(`ws://[::1]:${edge.tunnelPort}/tunnel`, { headers: { authorization: `Bearer ${credential()}` } });
    await new Promise((r) => ws.once('open', r));
    const e = edge;
    await until(() => e.tunnelHosts().includes(HOST));
    const started = Date.now();
    // The edge closes before any TLS session exists: an error or an empty close, never a response.
    const got = await httpsVia(edge.tlsPort, '/mcp').catch((err: Error) => err);
    expect(got instanceof Error || Number.isNaN(got.status)).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(edge.tunnelHosts()).toEqual([]);
    ws.terminate();
  }, 20_000);

  /** A tunnel the test drives by hand: authenticated, never asked to serve. */
  async function rawTunnel(token: string): Promise<WebSocket> {
    const ws = new WebSocket(`ws://[::1]:${edge!.tunnelPort}/tunnel`, { headers: { authorization: `Bearer ${token}` } });
    await new Promise((r) => ws.once('open', r));
    await until(() => edge!.tunnelHosts().includes(HOST));
    return ws;
  }
  const renew = (ws: WebSocket, token: string) => ws.send(encodeFrame(FRAME_CREDENTIAL, 0, Buffer.from(token)));

  it('drops a live tunnel when its credential runs out (a signed-out or forgotten Mac gets no new one)', async () => {
    edge = await startEdgeServer({ zone: ZONE, relayPublicKey: relayPublic, host: '::1' });
    const ws = await rawTunnel(credential(HOST, Date.now() + 500));
    const closed = new Promise((r) => ws.once('close', r));
    await until(() => edge!.tunnelHosts().length === 0, 3000);
    await closed;
  }, 10_000);

  it('keeps a tunnel whose Mac renews its credential, and drops one that shows another name or Mac', async () => {
    edge = await startEdgeServer({ zone: ZONE, relayPublicKey: relayPublic, host: '::1' });
    const ws = await rawTunnel(credential(HOST, Date.now() + 500));
    renew(ws, credential(HOST, Date.now() + 60_000));
    await new Promise((r) => setTimeout(r, 1000));
    expect(edge.tunnelHosts()).toEqual([HOST]);

    renew(ws, credential(HOST, Date.now() + 60_000, 'd2'));
    await until(() => edge!.tunnelHosts().length === 0);
    const other = await rawTunnel(credential());
    renew(other, credential(`m-zzzzzzzzzzzz.${ZONE}`));
    await until(() => edge!.tunnelHosts().length === 0);
    const expired = await rawTunnel(credential());
    renew(expired, credential(HOST, Date.now() - 1));
    await until(() => edge!.tunnelHosts().length === 0);
  }, 10_000);

  it('renews over the tunnel client without dropping open connections', async () => {
    await stack();
    // Replace the tunnel with one whose first credential is about to run out.
    tunnel!.close();
    await until(() => edge!.tunnelHosts().length === 0);
    const m = mac!;
    const context = createSecureContext({ key, cert });
    tunnel = connectEdgeTunnel({
      url: `ws://[::1]:${edge!.tunnelPort}/tunnel`,
      credential: () => credential(HOST, Date.now() + 600),
      onStream: (raw) => m.acceptConnection(new TLSSocket(raw, { isServer: true, secureContext: context })),
    });
    await until(() => edge!.tunnelHosts().includes(HOST));
    tunnel.renewCredential(credential());
    await new Promise((r) => setTimeout(r, 1000));
    expect(edge!.tunnelHosts()).toEqual([HOST]);
    expect((await httpsVia(edge!.tlsPort, '/.well-known/oauth-protected-resource/mcp')).status).toBe(200);
  }, 20_000);

  it("hands the Mac the client's address (from PROXY v1 on Fly, or the socket's own)", async () => {
    for (const proxyProtocol of [true, false]) {
      edge = await startEdgeServer({ zone: ZONE, relayPublicKey: relayPublic, host: '::1', proxyProtocol });
      const seen: Array<string | undefined> = [];
      tunnel = connectEdgeTunnel({
        url: `ws://[::1]:${edge.tunnelPort}/tunnel`,
        credential: () => credential(),
        onStream: (raw, clientAddress) => {
          seen.push(clientAddress);
          raw.destroy();
        },
      });
      const e = edge;
      await until(() => e.tunnelHosts().includes(HOST));
      const hello = await clientHello(HOST);
      const c = tcpConnect({ host: '::1', port: edge.tlsPort });
      c.on('error', () => {});
      c.write(Buffer.concat([proxyProtocol ? Buffer.from('PROXY TCP4 203.0.113.7 10.0.0.1 51234 443\r\n') : Buffer.alloc(0), hello]));
      await until(() => seen.length === 1);
      expect(seen[0]).toBe(proxyProtocol ? '203.0.113.7' : '::1');
      c.destroy();
      tunnel.close();
      await edge.close();
      edge = tunnel = null;
    }
  }, 20_000);

  it('caps open streams per client address, so one stalled client cannot fill a Mac', async () => {
    edge = await startEdgeServer({ zone: ZONE, relayPublicKey: relayPublic, host: '::1', proxyProtocol: true, maxStreamsPerSource: 2 });
    const held: Array<string | undefined> = [];
    // The Mac side holds each stream open, as a stalled handshake would.
    tunnel = connectEdgeTunnel({ url: `ws://[::1]:${edge.tunnelPort}/tunnel`, credential: () => credential(), onStream: (_raw, address) => void held.push(address) });
    const e = edge;
    await until(() => e.tunnelHosts().includes(HOST));
    const hello = await clientHello(HOST);
    const open = (source: string) => {
      const c = tcpConnect({ host: '::1', port: e.tlsPort });
      c.on('error', () => {});
      c.write(Buffer.concat([Buffer.from(`PROXY TCP4 ${source} 10.0.0.1 51234 443\r\n`), hello]));
      return new Promise<string>((resolve) => {
        c.once('data', (d) => resolve(d[0] === 0x15 ? 'refused' : 'data'));
        setTimeout(() => resolve('open'), 400);
      });
    };
    expect(await open('203.0.113.7')).toBe('open');
    expect(await open('203.0.113.7')).toBe('open');
    expect(await open('203.0.113.7')).toBe('refused');
    expect(await open('198.51.100.9')).toBe('open');
    expect(held).toEqual(['203.0.113.7', '203.0.113.7', '198.51.100.9']);
  }, 20_000);

  it('refuses a tunnel without a valid credential for its zone', async () => {
    edge = await startEdgeServer({ zone: ZONE, relayPublicKey: relayPublic, host: '::1' });
    const dnsOnly = signEdgeCredential(relayPrivate, { host: HOST, deviceId: 'd1', exp: Date.now() + 60_000 }, 'dns');
    for (const token of ['', credential(`m-abcdefghjkmn.other.zone`), credential(HOST, Date.now() - 1), dnsOnly]) {
      const ws = new WebSocket(`ws://[::1]:${edge.tunnelPort}/tunnel`, { headers: { authorization: `Bearer ${token}` } });
      const status = await new Promise<number>((resolve) => {
        ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.once('open', () => resolve(101));
        ws.once('error', () => {});
      });
      expect(status).toBe(401);
    }
    expect(edge.tunnelHosts()).toEqual([]);
  });
});
