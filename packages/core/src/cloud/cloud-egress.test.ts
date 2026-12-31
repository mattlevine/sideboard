import { Resolver } from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import https from 'node:https';
import { constrainedTls } from './workspace/github-ca.js';
import { signInHashes } from './workspace/model-gate.js';
import { afterEach, describe, expect, it } from 'vitest';
import { isForbiddenAddress, publicName } from './workspace/egress-policy.js';
import { EgressAudit } from './workspace/egress-audit.js';
import { startStubDns, type DnsDecision } from './workspace/stub-dns.js';
import { rewriteMcpHead, startSniProxy, type EgressDecision } from './workspace/sni-proxy.js';
import { workspaceRuleset } from './workspace/nftables.js';
import { generateSigningKeyPair } from './keys.js';
import { WorkspaceRouter, type RouterHost } from './host/router.js';
import { newMachineToken } from './host/launch-bearers.js';
import { fetchLaunchEnv, postAudit } from './workspace/host-link.js';
import { MACHINE_HEADER } from './workspace/wire.js';
import { testBroker } from './testing/test-broker.js';
import { until } from './testing/cloud-stack.js';

/**
 * The egress pieces in one process (docs/system/self-hosted-cloud.md §2.5;
 * §16 S2 checks 8, 9, 18, 20). The Docker e2e runs them as uid `egress`
 * behind nftables, with the agent as its own uid and real DNS.
 */

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
});

describe('private and reserved ranges', () => {
  it.each([
    '10.0.0.1',
    '169.254.169.254',
    '127.0.0.2',
    '100.64.1.1',
    '172.20.0.1',
    '192.168.1.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    'fdaa::3',
    'fdaa:0:1::2',
    'fc00::1',
    'fe80::1',
    '::1',
    '::',
    '::ffff:10.0.0.1',
    '::ffff:127.0.0.1',
    '64:ff9b::a00:1',
    'ff02::1',
    // Forms that carry a private IPv4 address inside them, which an attacker's DNS could answer with.
    '2002:a00:1::1',
    '2001:0:4136:e378:8000:63bf:3fff:fdd2',
    '64:ff9b:1::a00:1',
    '::10.0.0.1',
    'fec0::1',
    '100::1',
    'not-an-ip',
  ])('refuses %s (S2 check 18)', (ip) => expect(isForbiddenAddress(ip)).toBe(true));

  it.each(['104.16.0.1', '140.82.112.3', '2606:4700::6810:1', '::ffff:8.8.8.8', '2001:db8::1'])('allows %s', (ip) => expect(isForbiddenAddress(ip)).toBe(false));
});

describe('the stub resolver', () => {
  async function stub() {
    const decisions: DnsDecision[] = [];
    const s = await startStubDns({ host: '127.0.0.1', port: 0, onQuery: (d) => decisions.push(d) });
    cleanup.push(() => s.close());
    const resolver = new Resolver({ timeout: 1000, tries: 1 });
    resolver.setServers([`127.0.0.1:${s.port}`]);
    return { resolver, decisions };
  }

  it('answers every A name with the sentinel, AAAA with nothing, other types REFUSED; it never forwards (S2 check 9, in-process half)', async () => {
    const { resolver, decisions } = await stub();
    const random = `${Math.random().toString(36).slice(2)}.attacker.example`;
    // Private names too: it is the proxy that refuses them.
    for (const name of ['registry.npmjs.org', 'example.org', 'mcp.sideboard.internal', '_api.internal', 'metadata.google.internal', random]) {
      expect(await resolver.resolve4(name)).toEqual(['127.10.0.1']);
    }
    await expect(resolver.resolve6('registry.npmjs.org')).rejects.toMatchObject({ code: 'ENODATA' });
    await expect(resolver.resolveTxt('registry.npmjs.org')).rejects.toMatchObject({ code: 'EREFUSED' });
    expect(decisions.find((d) => d.name === random)?.answer).toBe('sentinel');
    expect(decisions.every((d) => ['sentinel', 'empty', 'refused'].includes(d.answer))).toBe(true);
  });

  it('binds UDP and TCP to the same free port, trying another when one side of a port is taken (S2 check 9, in-process half)', async () => {
    // Force the collision: the first port offered has its TCP side taken (UDP on it is free).
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    cleanup.push(() => new Promise<void>((r) => blocker.close(() => r())));
    const taken = (blocker.address() as net.AddressInfo).port;
    const offered: number[] = [];
    const s = await startStubDns({ host: '127.0.0.1', port: 0, pickPort: () => (offered.push(offered.length === 0 ? taken : 0), offered.at(-1)!) });
    cleanup.push(() => s.close());
    expect(offered[0]).toBe(taken);
    expect(offered.length).toBeGreaterThanOrEqual(2);
    expect(s.port).not.toBe(taken);
    // Both protocols answer on the port it settled on.
    const resolver = new Resolver({ timeout: 1000, tries: 1 });
    resolver.setServers([`127.0.0.1:${s.port}`]);
    expect(await resolver.resolve4('github.com')).toEqual(['127.10.0.1']);
    await new Promise<void>((resolve, reject) => {
      const sock = net.connect(s.port, '127.0.0.1', () => {
        sock.destroy();
        resolve();
      });
      sock.on('error', reject);
    });
  });

  it('never moves off a fixed port: a fixed port whose TCP side is taken is an error (S2 check 9, in-process half)', async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    cleanup.push(() => new Promise<void>((r) => blocker.close(() => r())));
    const taken = (blocker.address() as net.AddressInfo).port;
    await expect(startStubDns({ host: '127.0.0.1', port: taken })).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });

  it('answers over TCP too (S2 check 9, in-process half)', async () => {
    const decisions: DnsDecision[] = [];
    const s = await startStubDns({ host: '127.0.0.1', port: 0, onQuery: (d) => decisions.push(d) });
    cleanup.push(() => s.close());
    // A hand-built query for github.com A.
    const name = Buffer.concat([Buffer.from([6]), Buffer.from('github'), Buffer.from([3]), Buffer.from('com'), Buffer.from([0])]);
    const query = Buffer.concat([Buffer.from('abcd01000001000000000000', 'hex'), name, Buffer.from('00010001', 'hex')]);
    const reply = await new Promise<Buffer>((resolve) => {
      const sock = net.connect(s.port, '127.0.0.1', () => {
        const len = Buffer.alloc(2);
        len.writeUInt16BE(query.length);
        sock.write(Buffer.concat([len, query]));
      });
      sock.on('data', (d: Buffer) => {
        resolve(d.subarray(2));
        sock.destroy();
      });
    });
    expect(reply.readUInt16BE(6)).toBe(1); // one answer
    expect([...reply.subarray(reply.length - 4)]).toEqual([127, 10, 0, 1]);
  });
});

describe('the transparent proxy', () => {
  async function proxy(resolve: (host: string) => Promise<string[]>, router: Parameters<typeof startSniProxy>[0]['router'] = null, machineToken: string | null = null) {
    const decisions: EgressDecision[] = [];
    const p = await startSniProxy({ listenHost: '127.0.0.1', tlsPort: 0, httpPort: 0, resolve, router, machineToken, onDecision: (d) => decisions.push(d) });
    cleanup.push(() => p.close());
    return { p, decisions };
  }

  const tlsTo = (port: number, servername: string | undefined) =>
    new Promise<string>((resolve) => {
      const s = tls.connect({ host: '127.0.0.1', port, ...(servername ? { servername } : {}), rejectUnauthorized: false, timeout: 2000 });
      s.on('error', (e) => resolve(`error:${(e as NodeJS.ErrnoException).code ?? e.message}`));
      s.on('close', () => resolve('closed'));
      s.on('secureConnect', () => resolve('connected'));
    });

  it('refuses no SNI, a private name, and every private or reserved answer (S2 check 18) (S2 check 8, in-process half)', async () => {
    const answers: Record<string, string[]> = {
      'registry.npmjs.org': ['10.0.0.1'],
      'api.github.com': ['169.254.169.254'],
      'github.com': ['127.0.0.2'],
      'codeload.github.com': ['fdaa::3'],
      'pypi.org': ['::ffff:10.0.0.1'],
      'private.example': ['104.16.0.1', '10.1.1.1'],
    };
    const { p, decisions } = await proxy(async (h) => answers[h] ?? []);
    expect(await tlsTo(p.tlsPort, undefined)).not.toBe('connected');
    expect(await tlsTo(p.tlsPort, 'metadata.google.internal')).not.toBe('connected');
    for (const name of Object.keys(answers)) expect(await tlsTo(p.tlsPort, name)).not.toBe('connected');
    await new Promise((r) => setTimeout(r, 50));
    expect(decisions.filter((d) => d.allowed)).toEqual([]);
    expect(decisions.map((d) => d.reason)).toEqual(
      expect.arrayContaining(['no SNI', 'not a public host name', 'resolves to a private or reserved address (10.0.0.1)', 'resolves to a private or reserved address (169.254.169.254)', 'resolves to a private or reserved address (127.0.0.2)', 'resolves to a private or reserved address (fdaa::3)', 'resolves to a private or reserved address (::ffff:10.0.0.1)', 'resolves to a private or reserved address (10.1.1.1)']),
    );
  });

  it('a rebinding name that answers public, then private, is refused on the second answer (S2 check 18)', async () => {
    let n = 0;
    const { p, decisions } = await proxy(async () => (n++ === 0 ? ['192.0.2.10'] : ['10.0.0.1']));
    void tlsTo(p.tlsPort, 'rebind.example');
    await new Promise((r) => setTimeout(r, 100));
    expect(await tlsTo(p.tlsPort, 'rebind.example')).not.toBe('connected');
    expect(decisions.map((d) => [d.allowed, d.address ?? d.reason])).toEqual([
      [true, '192.0.2.10'],
      [false, 'resolves to a private or reserved address (10.0.0.1)'],
    ]);
  });

  it('refuses a name whose lookup failed, and says which DNS error it was', async () => {
    const { p, decisions } = await proxy(async () => {
      throw new Error('A ESERVFAIL, AAAA ESERVFAIL');
    });
    expect(await tlsTo(p.tlsPort, 'registry.npmjs.org')).not.toBe('connected');
    await new Promise((r) => setTimeout(r, 50));
    expect(decisions.map((d) => [d.allowed, d.reason])).toEqual([[false, 'lookup failed (A ESERVFAIL, AAAA ESERVFAIL)']]);
  });

  async function mcpPath() {
    const identity = generateSigningKeyPair();
    const a = newMachineToken();
    const audit: string[] = [];
    const host: RouterHost = {
      identity,
      now: Date.now,
      audit: (e, d) => audit.push(`${e}:${String(d.reason ?? '')}`),
      admission: () => ({ allow: true }),
      machineByTokenHash: (h) => (h === a.tokenHash ? { machineId: 'm-a', workspaceId: 'ws_aaaaaaaaaa', project: '/a' } : null),
      releaseLaunchEnv: async (m, _req, launch) => ({ env: {}, released: [], mcpServers: (await broker.beginLaunch({ workspace: m.workspaceId, launch, project: m.project })).servers }),
      mcpHandle: (req, res, ctx) => broker.handle(req, res, { workspace: ctx.workspace }),
    };
    const broker = testBroker((e, d) => audit.push(`${e}:${String(d.reason ?? '')}`));
    const router = new WorkspaceRouter(host);
    const { port } = await router.listen({ port: 0, host: '127.0.0.1' });
    cleanup.push(() => router.close());
    const target = { host: '127.0.0.1', port, pin: identity.publicKey };
    const env = await fetchLaunchEnv(target, a.token, { workspaceId: 'ws_aaaaaaaaaa', chatId: 'c', harness: 'claude' });
    const auth = env.mcpServers[0]!.headers!.Authorization!;
    const { p, decisions } = await proxy(async () => [], target, a.token);
    const http = (head: string | Buffer) =>
      new Promise<string>((resolve) => {
        const s = net.connect(p.httpPort, '127.0.0.1', () => s.write(head));
        let out = '';
        s.on('data', (d: Buffer) => (out += d.toString()));
        s.on('close', () => resolve(out));
        s.on('error', () => resolve(out));
      });
    return { broker, audit, auth, p, decisions, http, env };
  }

  it('routes mcp.sideboard.internal over HTTP to the pinned 8791, adds this machine’s token and drops the agent’s (S2 check 2, in-process half)', async () => {
    const { broker, audit, auth, p, decisions, http, env } = await mcpPath();
    expect(env.mcpServers[0]!.url).toBe('http://mcp.sideboard.internal/mcp/linear');
    // The agent tries to bring its own machine header: it is dropped, and with no bearer the broker says 401.
    expect(await http(`POST /mcp/linear/ HTTP/1.1\r\nHost: mcp.sideboard.internal\r\n${MACHINE_HEADER}: sbm_forged\r\ncontent-length: 0\r\n\r\n`)).toMatch(/^HTTP\/1\.1 401/);
    for (const method of ['POST', 'GET', 'DELETE']) {
      const ok = await http(`${method} /mcp/linear HTTP/1.1\r\nHost: mcp.sideboard.internal\r\nAuthorization: ${auth}\r\ncontent-length: 0\r\n\r\n`);
      expect(ok).toMatch(/^HTTP\/1\.1 200/);
      expect(ok).toContain('mcp-ok');
    }
    // The broker saw the connection's workspace, the agent's Authorization unchanged, and no machine header.
    expect(broker.seen.slice(1).map((r) => [r.method, r.workspace, r.authorization, r.machineHeader])).toEqual(['POST', 'GET', 'DELETE'].map((m) => [m, 'ws_aaaaaaaaaa', auth, null]));
    // Only /mcp/ on the cloud host: the launch-env route is not reachable through the proxy.
    expect(await http(`POST /v1/launch-env HTTP/1.1\r\nHost: mcp.sideboard.internal\r\ncontent-length: 2\r\n\r\n{}`)).toMatch(/^HTTP\/1\.1 404/);
    // MCP over TLS on 443 is refused: the proxy does not terminate TLS in S2.
    expect(await tlsTo(p.tlsPort, 'mcp.sideboard.internal')).not.toBe('connected');
    expect(audit).toContain('router-refused:no live launch bearer for this workspace');
    expect(decisions.some((d) => d.reason === 'only /mcp/ on the cloud host')).toBe(true);
  });

  it('streams SSE through the proxy and the router without buffering, and a client that leaves closes the broker’s response', async () => {
    const { broker, auth, p } = await mcpPath();
    const sock = net.connect(p.httpPort, '127.0.0.1');
    let got = '';
    const first = new Promise<void>((resolve) =>
      sock.on('data', (d: Buffer) => {
        got += d.toString();
        if (got.includes('data: one')) resolve();
      }),
    );
    sock.write(`GET /mcp/sse HTTP/1.1\r\nHost: mcp.sideboard.internal\r\nAuthorization: ${auth}\r\naccept: text/event-stream\r\n\r\n`);
    // The first event arrives while the broker is still holding its response open.
    await first;
    expect(got).toMatch(/text\/event-stream/);
    expect(got).not.toContain('data: two');
    expect(broker.closed).toEqual([]);
    // The agent goes away: the broker's `res` closes.
    sock.destroy();
    await until(() => broker.closed.includes('sse'), 3000, 'broker saw the disconnect');
    broker.releaseSse();
  });

  it('carries an 8 MiB body through the proxy and the router to the broker', async () => {
    const { auth, http } = await mcpPath();
    const body = Buffer.alloc(8 * 1024 * 1024, 0x61);
    const head = Buffer.from(`POST /mcp/echo HTTP/1.1\r\nHost: mcp.sideboard.internal\r\nAuthorization: ${auth}\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n`);
    const out = await http(Buffer.concat([head, body]));
    expect(out).toMatch(/^HTTP\/1\.1 200/);
    expect(out).toContain(`{"bytes":${body.length}}`);
  });

  it('rewrites only /mcp/ heads and always closes after one request', () => {
    expect(rewriteMcpHead('GET /v1/control HTTP/1.1\r\nHost: x\r\n\r\n', 't')).toBeNull();
    const r = rewriteMcpHead(`POST /mcp/x HTTP/1.1\r\nHost: mcp.sideboard.internal\r\nConnection: keep-alive\r\n${MACHINE_HEADER}: evil\r\n\r\n`, 'sbm_t')!;
    expect(r.head).toContain(`${MACHINE_HEADER}: sbm_t`);
    expect(r.head).not.toContain('evil');
    expect(r.head).toContain('connection: close');
    expect(r.head).not.toMatch(/keep-alive/i);
  });
});

describe('a sealed run’s proxy', () => {
  async function sealedProxy() {
    const decisions: EgressDecision[] = [];
    const asked: string[] = [];
    const received: { url: string; body: string }[] = [];
    const vendor = constrainedTls('stand-in model', ['api.anthropic.com']);
    const model = https.createServer({ key: vendor.key, cert: vendor.issue('api.anthropic.com') }, (req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        received.push({ url: req.url!, body });
        res.end('the model’s answer');
      });
    });
    await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
    cleanup.push(() => new Promise<void>((r) => (model.closeAllConnections(), model.close(() => r()))));
    const own = constrainedTls('this machine', ['api.anthropic.com']);
    const p = await startSniProxy({
      listenHost: '127.0.0.1',
      tlsPort: 0,
      httpPort: 0,
      resolve: async (name) => (asked.push(name), []),
      router: null,
      machineToken: null,
      sealed: {
        hosts: ['status.example.com'],
        models: ['api.anthropic.com'],
        tls: own,
        signIns: () => new Set(signInHashes({ ANTHROPIC_API_KEY: 'made-up-key' })),
        dial: async () => ({ address: '127.0.0.1', port: (model.address() as net.AddressInfo).port, ca: vendor.ca }),
      },
      onDecision: (d) => decisions.push(d),
    });
    cleanup.push(() => p.close());
    const turn = (body: unknown) =>
      new Promise<{ status: number; text: string }>((resolve, reject) => {
        const text = JSON.stringify(body);
        const out = https.request(
          { host: '127.0.0.1', port: p.tlsPort, servername: 'api.anthropic.com', ca: own.ca, method: 'POST', path: '/v1/messages', agent: false, headers: { host: 'api.anthropic.com', 'x-api-key': 'made-up-key', 'content-length': String(Buffer.byteLength(text)) } },
          (res) => {
            let all = '';
            res.on('data', (c: Buffer) => (all += c.toString()));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, text: all }));
          },
        );
        out.on('error', reject);
        out.end(text);
      });
    const closed = (port: number, open: (s: net.Socket) => void, servername?: string) =>
      new Promise<string>((resolve) => {
        let out = '';
        const s = servername ? tls.connect({ host: '127.0.0.1', port, servername, rejectUnauthorized: false }) : net.connect(port, '127.0.0.1', () => open(s));
        s.on('data', (d: Buffer) => (out += d.toString()));
        s.on('error', () => resolve(out));
        s.on('close', () => resolve(out));
      });
    return { p, decisions, asked, received, turn, closed };
  }

  it('takes a turn to the model through the gate, and no web tool with it', async () => {
    const { turn, received } = await sealedProxy();
    const messages = [{ role: 'user', content: 'go' }];
    expect(await turn({ model: 'm', messages })).toEqual({ status: 200, text: 'the model’s answer' });
    const refused = await turn({ model: 'm', messages, tools: [{ type: 'web_search_20250305', name: 'web_search' }] });
    expect(refused.status).toBe(403);
    expect(received).toEqual([{ url: '/v1/messages', body: JSON.stringify({ model: 'm', messages }) }]);
  });

  it('refuses a site off the list before looking it up, and plain HTTP to one on it', async () => {
    const { p, decisions, asked, closed } = await sealedProxy();
    await closed(p.tlsPort, () => {}, 'data-in-a-name.attacker.example');
    expect(asked).toEqual([]);
    expect(await closed(p.httpPort, (s) => s.write('GET / HTTP/1.1\r\nHost: status.example.com\r\n\r\n'))).toMatch(/^HTTP\/1\.1 403/);
    expect(await closed(p.httpPort, (s) => s.write('GET / HTTP/1.1\r\nHost: attacker.example\r\n\r\n'))).toMatch(/^HTTP\/1\.1 403/);
    await closed(p.tlsPort, () => {}, 'status.example.com');
    expect(asked).toEqual(['status.example.com']);
    expect(decisions.map((d) => d.reason)).toEqual(expect.arrayContaining(['not one of this sealed run’s sites', 'a sealed run reaches its sites by HTTPS only']));
  });
});

describe('the firewall', () => {
  it('gives a run’s command user the stub and the proxy only, and drops the rest', () => {
    const rules = workspaceRuleset({ hostAddresses: ['fdaa:0:1:a7b:1::2'], uids: { sideboard: 10001, agent: 10002, egress: 10003, runner: 10020 } });
    expect(rules.split('\n').filter((line) => line.includes('10020')).map((line) => line.trim())).toEqual([
      'meta skuid 10020 ip daddr 127.0.0.53 udp dport 53 accept',
      'meta skuid 10020 ip daddr 127.0.0.53 tcp dport 53 accept',
      'meta skuid 10020 ip daddr 127.10.0.1 tcp dport { 80, 443 } accept',
      'meta skuid 10020 drop',
    ]);
  });

  it('the ruleset lets the agent reach only the stub, the proxy and its own loopback, and accepts nothing inbound', () => {
    const rules = workspaceRuleset({ hostAddresses: ['fdaa:0:1:a7b:1::2'], uids: { sideboard: 10001, agent: 10002, egress: 10003 } });
    expect(rules).toContain('type filter hook input priority 0; policy drop;');
    expect(rules).toContain('type filter hook output priority 0; policy drop;');
    expect(rules).toContain('meta skuid 10002 ip daddr 127.0.0.53 udp dport 53 accept');
    expect(rules).toContain('meta skuid 10002 ip daddr 127.10.0.1 tcp dport { 80, 443 } accept');
    expect(rules).toContain('meta skuid 10002 drop');
    expect(rules).toContain('meta skuid { 10001, 10003 } ip6 daddr fdaa:0:1:a7b:1::2 tcp dport 8791 accept');
    expect(rules).toContain('meta skuid { 10001, 10003 } ip6 daddr fdaa::3 udp dport 53 accept');
    // The agent has no rule naming 8791 or fdaa::3.
    expect(rules.split('\n').filter((l) => l.includes('skuid 10002') && (l.includes('8791') || l.includes('fdaa')))).toEqual([]);
  });
});

describe('open egress', () => {
  it('a public name is dotted, not an address in any spelling, and not under a private suffix', () => {
    for (const name of ['example.org', 'news.ycombinator.com', 'a_b.example.co.uk', 'EXAMPLE.org.', 'metadata.example.com']) expect(publicName(name), name).toBe(true);
    const never = ['localhost', 'nas', 'a.localhost', 'printer.local', '_api.internal', 'metadata.google.internal', 'x.flycast.internal.', 'router.lan', 'x.home.arpa', 'sprite.internal'];
    const addresses = ['169.254.169.254', '10.0.0.1', '93.184.215.14', '127.1', '0x7f.0.0.0x1', '2130706433', '[::1]', 'fdaa::3', '', 'a..b', 'evil.com/path', 'a b.com'];
    for (const name of [...never, ...addresses]) expect(publicName(name), name).toBe(false);
  });

  async function open(resolve: (host: string) => Promise<string[]>, onDecision: (d: EgressDecision) => void = () => {}) {
    const decisions: EgressDecision[] = [];
    const asked: string[] = [];
    const p = await startSniProxy({
      listenHost: '127.0.0.1',
      tlsPort: 0,
      httpPort: 0,
      resolve: (h) => (asked.push(h), resolve(h)),
      router: null,
      machineToken: null,
      onDecision: (d) => (decisions.push(d), onDecision(d)),
    });
    cleanup.push(() => p.close());
    const tlsTo = (servername: string) => {
      const s = tls.connect({ host: '127.0.0.1', port: p.tlsPort, servername, rejectUnauthorized: false });
      s.on('error', () => {});
      cleanup.push(() => void s.destroy());
    };
    const httpTo = (host: string) => {
      const s = net.connect(p.httpPort, '127.0.0.1', () => s.write(`GET / HTTP/1.1\r\nHost: ${host}\r\n\r\n`));
      s.on('error', () => {});
      cleanup.push(() => void s.destroy());
    };
    const decided = (n: number) => until(() => decisions.length >= n, 3000, `${n} egress decisions`);
    return { decisions, asked, tlsTo, httpTo, decided };
  }

  it('connects any public host, and the host’s audit log records each through the router (S2 check 8, in-process half)', async () => {
    const identity = generateSigningKeyPair();
    const machine = newMachineToken();
    const log: [string, Record<string, unknown>][] = [];
    const router = new WorkspaceRouter({
      identity,
      now: Date.now,
      audit: (e, d) => log.push([e, d]),
      admission: () => ({ allow: true }),
      machineByTokenHash: (h) => (h === machine.tokenHash ? { machineId: 'm-a', workspaceId: 'ws_aaaaaaaaaa', project: '/a' } : null),
      releaseLaunchEnv: async () => ({ env: {}, released: [], mcpServers: [] }),
      mcpHandle: async () => {},
    } as RouterHost);
    const { port } = await router.listen({ port: 0, host: '127.0.0.1' });
    cleanup.push(() => router.close());
    const audit = new EgressAudit((batch) => postAudit({ host: '127.0.0.1', port, pin: identity.publicKey }, machine.token, batch));
    const { decisions, tlsTo, httpTo, decided } = await open(
      async () => ['192.0.2.10'],
      (d) => audit.egress(d),
    );
    tlsTo('news.example.com');
    await decided(1);
    httpTo('docs.example.com');
    await decided(2);
    tlsTo('api.anthropic.com');
    await decided(3);
    await audit.flush();
    expect(decisions.map((d) => [d.host, d.allowed, d.reason])).toEqual([
      ['news.example.com', true, 'public address'],
      ['docs.example.com', true, 'public address'],
      ['api.anthropic.com', true, 'public address'],
    ]);
    const recorded = log.filter(([e]) => e === 'ws-egress-allowed').map(([, d]) => [d.host, d.workspace]);
    expect(recorded).toEqual(['news.example.com', 'docs.example.com', 'api.anthropic.com'].map((h) => [h, 'ws_aaaaaaaaaa']));
  });

  it('still refuses every private answer for a public name, and never looks up a private name or an address', async () => {
    const answers: Record<string, string[]> = {
      'a.evil.example': ['10.0.0.1'],
      'metadata.evil.example': ['169.254.169.254'],
      'loop.evil.example': ['127.0.0.1'],
      'six.evil.example': ['fdaa:0:1::3'],
      'mixed.evil.example': ['93.184.215.14', '192.168.0.1'],
    };
    const { decisions, asked, tlsTo, httpTo, decided } = await open(async (h) => answers[h] ?? []);
    for (const name of Object.keys(answers)) tlsTo(name);
    await decided(5);
    for (const host of ['169.254.169.254', '[fdaa::3]', 'metadata.google.internal', '_api.internal:4280', 'localhost', 'db.lan']) httpTo(host);
    tlsTo('anything.internal');
    await decided(12);
    expect(decisions.filter((d) => d.allowed)).toEqual([]);
    expect(asked.sort()).toEqual(Object.keys(answers).sort());
    expect(decisions.slice(0, 5).every((d) => d.reason.startsWith('resolves to a private or reserved address'))).toBe(true);
    expect(decisions.slice(5).every((d) => d.reason === 'not a public host name')).toBe(true);
  });

  it('a rebinding name is checked again on every connection, and only the checked address is dialled', async () => {
    let n = 0;
    const { decisions, asked, tlsTo, decided } = await open(async () => (n++ === 0 ? ['192.0.2.10'] : ['10.0.0.1']));
    tlsTo('rebind.evil.example');
    await decided(1);
    tlsTo('rebind.evil.example');
    await decided(2);
    expect(asked).toHaveLength(2);
    expect(decisions.map((d) => [d.allowed, d.address ?? d.reason])).toEqual([
      [true, '192.0.2.10'],
      [false, 'resolves to a private or reserved address (10.0.0.1)'],
    ]);
  });
});
