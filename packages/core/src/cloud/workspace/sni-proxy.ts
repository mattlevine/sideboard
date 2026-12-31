import net from 'node:net';
import { Resolver } from 'node:dns/promises';
import { parseSni } from '../../edge/sni.js';
import { FLY_RESOLVER, isForbiddenAddress, publicName } from './egress-policy.js';
import type { GithubTls, ProxyTls } from './github-ca.js';
import { githubIntercept } from './github-intercept.js';
import { pinnedSocket, type HostTarget } from './host-link.js';
import { automationIntercept } from './automation-intercept.js';
import { connectionIntercept, type ConnectionsCarry } from './connection-intercept.js';
import { modelGate, type Dial } from './model-gate.js';
import { connectionServiceOf, hostName, isGithubHost, isVendorHost, MACHINE_HEADER, MCP_HOSTNAME, ROUTES } from './wire.js';

/**
 * The transparent egress proxy (docs/system/self-hosted-cloud.md §2.5), run
 * by uid `egress` on the sentinel address, ports 443 and 80. The agent
 * resolves a permitted name through the stub (127.10.0.1) and connects
 * here with no proxy settings at all. Permitted is any public host name
 * (egress-policy.ts).
 *
 * - **443:** reads the ClientHello's SNI without decrypting, checks that the
 *   name is permitted, resolves the real address itself, and splices
 *   the bytes through, so certificates are verified end to end by the client.
 *   The exception is GitHub's hosts (S4): TLS ends here, with this boot's own
 *   CA, and each request goes to the cloud host, which decides what reaches
 *   GitHub (github-intercept.ts). On an automation machine the vendor hosts
 *   are ended and carried the same way (automation-intercept.ts), and on any
 *   other while a connected account covers them (§28).
 * - **80:** reads the request head's `Host`. `mcp.sideboard.internal` is
 *   never resolved: the request goes over a pinned TLS connection to 8791
 *   with this machine's token added (and any the agent sent removed), and
 *   only to `/mcp/…`. Other permitted names are spliced to port 80.
 * - **Redirects** are never followed here: a client that follows one makes a
 *   new connection, checked like any other.
 * - **Fail closed:** no SNI, a name that is not permitted, a resolved address in a
 *   private or reserved range, or a lookup failure is refused. The proxy
 *   connects only to the address it checked, so a rebinding answer between
 *   check and connect cannot swap in a private one.
 */

export type EgressDecision = { port: number; host: string; allowed: boolean; reason: string; address?: string };

export type SniProxyOptions = {
  listenHost: string;
  tlsPort: number;
  httpPort: number;
  /** Real addresses for a name; default: A and AAAA through Fly's resolver. */
  resolve?: (host: string) => Promise<string[]>;
  /** The pinned cloud host, and this machine's token, for `mcp.sideboard.internal`. */
  router: HostTarget | null;
  machineToken: string | null;
  /** S4: this boot's certificate for github.com and api.github.com. Without it they are spliced (tests of the S2 halves). */
  github?: GithubTls;
  /** An automation machine: its certificate for the vendor hosts. Unset everywhere else, where they are spliced. */
  vendor?: GithubTls;
  /** §28: every other machine's, for the connected vendors' names, used while the cloud host lists them (connection-intercept.ts). */
  connections?: ConnectionsCarry;
  /**
   * A sealed prompt run's machine: `hosts` (the approved sites), `models` (its
   * agent's own, through model-gate.ts), GitHub and the connections through the
   * cloud host, and nothing else.
   */
  sealed?: { hosts: readonly string[]; models: readonly string[]; tls: ProxyTls; signIns: () => ReadonlySet<string>; dial?: Dial };
  /** Upstream ports (tests point them elsewhere). */
  upstreamTlsPort?: number;
  upstreamHttpPort?: number;
  onDecision?: (d: EgressDecision) => void;
};

const NOT_LISTED = 'not one of this sealed run’s sites';
const MAX_HEAD = 16 * 1024;
const HELLO_TIMEOUT_MS = 10_000;

export function flyResolver(servers: string[] = [FLY_RESOLVER]): (host: string) => Promise<string[]> {
  const resolver = new Resolver({ timeout: 3000, tries: 2 });
  resolver.setServers(servers.map((s) => (s.includes(':') && !s.startsWith('[') ? `[${s}]` : s)));
  return async (host) => {
    const [v4, v6] = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    const addrs = [...(v4.status === 'fulfilled' ? v4.value : []), ...(v6.status === 'fulfilled' ? v6.value : [])];
    // Nothing to connect to: say what the resolver answered, or the refusal cannot be diagnosed.
    if (addrs.length === 0 && (v4.status === 'rejected' || v6.status === 'rejected')) throw new Error(`A ${dnsCode(v4)}, AAAA ${dnsCode(v6)}`);
    return addrs;
  };
}

function dnsCode(r: PromiseSettledResult<string[]>): string {
  return r.status === 'fulfilled' ? 'empty' : ((r.reason as NodeJS.ErrnoException).code ?? 'error');
}

/** Check every resolved address; return the one to connect to, or why not. */
export async function checkedAddress(host: string, resolve: (host: string) => Promise<string[]>): Promise<{ address: string } | { reason: string }> {
  let addrs: string[];
  try {
    addrs = await resolve(host);
  } catch (err) {
    return { reason: `lookup failed (${(err as Error).message})` };
  }
  if (addrs.length === 0) return { reason: 'no address' };
  const bad = addrs.find((a) => isForbiddenAddress(a));
  if (bad) return { reason: `resolves to a private or reserved address (${bad})` };
  return { address: addrs[0]! };
}

function headEnd(buf: Buffer): number {
  const at = buf.indexOf('\r\n\r\n');
  return at < 0 ? -1 : at + 4;
}

/** Rewrite an HTTP/1.x request head for 8791: drop the agent's machine header, add ours, close after one request. */
export function rewriteMcpHead(head: string, machineToken: string): { head: string; path: string } | null {
  const lines = head.split('\r\n');
  const m = /^([A-Z]+) (\S+) (HTTP\/1\.[01])$/.exec(lines[0] ?? '');
  if (!m) return null;
  const path = m[2]!;
  if (!path.startsWith(ROUTES.mcp)) return null;
  const kept = lines.slice(1).filter((l) => l && !/^(x-sideboard-machine|connection|proxy-connection|keep-alive)\s*:/i.test(l));
  return { head: [`${m[1]} ${path} ${m[3]}`, ...kept, `${MACHINE_HEADER}: ${machineToken}`, 'connection: close', '', ''].join('\r\n'), path };
}

function hostHeader(head: string): string | null {
  const m = /^host:\s*([^\r\n]+)$/im.exec(head);
  return m ? m[1]!.trim().toLowerCase().replace(/:\d+$/, '') : null;
}

export type SniProxy = { close(): Promise<void>; tlsPort: number; httpPort: number };

export async function startSniProxy(opts: SniProxyOptions): Promise<SniProxy> {
  const resolve = opts.resolve ?? flyResolver();
  const decide = (d: EgressDecision) => opts.onDecision?.(d);
  const notPublic = 'not a public host name';
  const live = new Set<net.Socket>();
  const track = (s: net.Socket) => {
    live.add(s);
    s.on('close', () => live.delete(s));
    return s;
  };

  const splice = async (client: net.Socket, first: Buffer, host: string, port: number, upstreamPort: number) => {
    const target = await checkedAddress(host, resolve);
    if ('reason' in target) {
      decide({ port, host, allowed: false, reason: target.reason });
      client.destroy();
      return;
    }
    decide({ port, host, allowed: true, reason: 'public address', address: target.address });
    const upstream = track(net.connect({ host: target.address, port: upstreamPort }));
    upstream.once('connect', () => {
      upstream.write(first);
      client.pipe(upstream);
      upstream.pipe(client);
      client.resume();
    });
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    upstream.on('error', end);
    client.on('error', end);
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  };

  const github =
    opts.github && opts.router && opts.machineToken
      ? githubIntercept({ tls: opts.github, router: opts.router, machineToken: opts.machineToken, onError: (reason) => decide({ port: opts.tlsPort, host: 'github.com', allowed: false, reason }) })
      : null;

  const carrier = (certificate: GithubTls | undefined, intercept: typeof automationIntercept) =>
    certificate && opts.router && opts.machineToken
      ? intercept({ tls: certificate, router: opts.router, machineToken: opts.machineToken, onError: (reason) => decide({ port: opts.tlsPort, host: 'vendor', allowed: false, reason }) })
      : null;
  const vendor = carrier(opts.vendor, automationIntercept);
  const connected = opts.vendor ? null : carrier(opts.connections?.tls, connectionIntercept);
  /** A connected vendor's name, on a machine whose cloud host lists them. */
  const isConnection = (host: string) => connected !== null && connectionServiceOf(host) !== null && opts.connections!.listed();

  const sealed = opts.sealed;
  const checkedDial: Dial = async (host) => {
    const target = await checkedAddress(host, resolve);
    if ('reason' in target) throw new Error(target.reason);
    return { address: target.address, port: opts.upstreamTlsPort ?? 443 };
  };
  const gate =
    sealed && sealed.models.length > 0
      ? modelGate({ tls: sealed.tls, hosts: sealed.models, signIns: sealed.signIns, dial: sealed.dial ?? checkedDial, onError: (reason) => decide({ port: opts.tlsPort, host: 'model', allowed: false, reason }) })
      : null;

  const tls = net.createServer({ pauseOnConnect: false }, (client) => {
    track(client);
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => client.destroy(), HELLO_TIMEOUT_MS);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      const sni = parseSni(buf);
      if (sni.status === 'need-more') return;
      clearTimeout(timer);
      client.off('data', onData);
      client.pause();
      if (sni.status !== 'ok') {
        decide({ port: opts.tlsPort, host: '', allowed: false, reason: 'no SNI' });
        client.destroy();
        return;
      }
      if (sni.host === MCP_HOSTNAME || !publicName(sni.host)) {
        decide({ port: opts.tlsPort, host: sni.host, allowed: false, reason: sni.host === MCP_HOSTNAME ? 'MCP is plain HTTP to the proxy' : notPublic });
        client.destroy();
        return;
      }
      // GitHub's hosts never go around the cloud host (§2.5).
      if (isGithubHost(sni.host)) {
        if (github) {
          decide({ port: opts.tlsPort, host: sni.host, allowed: true, reason: 'cloud host (GitHub)' });
          github.take(client, buf);
          return;
        }
        // Nothing to carry it: refused, and a private or reserved answer is still the reason given.
        void checkedAddress(sni.host, resolve).then((target) => {
          decide({ port: opts.tlsPort, host: sni.host, allowed: false, reason: 'reason' in target ? target.reason : 'no cloud host to carry GitHub' });
          client.destroy();
        });
        return;
      }
      // An automation's vendor hosts go to the cloud host, which holds the key; never around it.
      if (opts.vendor && isVendorHost(sni.host)) {
        decide({ port: opts.tlsPort, host: sni.host, allowed: Boolean(vendor), reason: vendor ? 'cloud host (vendor key)' : 'no cloud host to carry this vendor' });
        if (vendor) vendor.take(client, buf);
        else client.destroy();
        return;
      }
      // §28: the vendors' rules hold at the host, so nothing of theirs goes around it.
      if (isConnection(sni.host)) {
        decide({ port: opts.tlsPort, host: sni.host, allowed: true, reason: 'cloud host (connections)' });
        connected!.take(client, buf);
        return;
      }
      if (sealed) {
        const host = hostName(sni.host);
        if (gate && sealed.models.includes(host)) {
          decide({ port: opts.tlsPort, host: sni.host, allowed: true, reason: 'this sealed run’s model' });
          gate.take(client, buf);
          return;
        }
        // Refused before it is looked up: a name is itself something that can leave.
        if (!sealed.hosts.includes(host)) {
          decide({ port: opts.tlsPort, host: sni.host, allowed: false, reason: NOT_LISTED });
          client.destroy();
          return;
        }
      }
      void splice(client, buf, sni.host, opts.tlsPort, opts.upstreamTlsPort ?? 443);
    };
    client.on('data', onData);
    client.on('error', () => clearTimeout(timer));
  });

  const http = net.createServer((client) => {
    track(client);
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => client.destroy(), HELLO_TIMEOUT_MS);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      const end = headEnd(buf);
      if (end < 0) {
        if (buf.length > MAX_HEAD) client.destroy();
        return;
      }
      clearTimeout(timer);
      client.off('data', onData);
      client.pause();
      const head = buf.subarray(0, end).toString('latin1');
      const rest = buf.subarray(end);
      const host = hostHeader(head);
      if (!host || (host !== MCP_HOSTNAME && !publicName(host))) {
        decide({ port: opts.httpPort, host: host ?? '', allowed: false, reason: host ? notPublic : 'no Host header' });
        client.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
        return;
      }
      if (host === MCP_HOSTNAME) {
        void toRouter(client, head, rest);
        return;
      }
      if (sealed) {
        decide({ port: opts.httpPort, host, allowed: false, reason: sealed.hosts.includes(hostName(host)) ? 'a sealed run reaches its sites by HTTPS only' : NOT_LISTED });
        client.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
        return;
      }
      // Plain HTTP carries a credential where nothing checks it: GitHub is reached by HTTPS only.
      if (isGithubHost(host)) {
        decide({ port: opts.httpPort, host, allowed: false, reason: 'GitHub is reached by HTTPS only' });
        client.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
        return;
      }
      if (opts.vendor && isVendorHost(host)) {
        decide({ port: opts.httpPort, host, allowed: false, reason: 'a vendor with a key is reached by HTTPS only' });
        client.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
        return;
      }
      if (isConnection(host)) {
        decide({ port: opts.httpPort, host, allowed: false, reason: 'Vercel and Supabase are reached by HTTPS only' });
        client.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
        return;
      }
      void splice(client, buf, host, opts.httpPort, opts.upstreamHttpPort ?? 80);
    };
    client.on('data', onData);
    client.on('error', () => clearTimeout(timer));
  });

  const toRouter = async (client: net.Socket, head: string, rest: Buffer) => {
    const rewritten = opts.machineToken ? rewriteMcpHead(head, opts.machineToken) : null;
    if (!opts.router || !rewritten) {
      decide({ port: opts.httpPort, host: MCP_HOSTNAME, allowed: false, reason: opts.router ? 'only /mcp/ on the cloud host' : 'no cloud host' });
      client.end('HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    let upstream: net.Socket;
    try {
      upstream = track(await pinnedSocket(opts.router));
    } catch (err) {
      decide({ port: opts.httpPort, host: MCP_HOSTNAME, allowed: false, reason: `cloud host: ${(err as Error).message}` });
      client.end('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    decide({ port: opts.httpPort, host: MCP_HOSTNAME, allowed: true, reason: 'cloud host (pinned)' });
    upstream.write(rewritten.head);
    upstream.write(rest);
    client.pipe(upstream);
    upstream.pipe(client);
    client.resume();
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    upstream.on('error', end);
    client.on('error', end);
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  };

  const listen = (server: net.Server, port: number) =>
    new Promise<number>((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(port, opts.listenHost, () => resolveListen((server.address() as net.AddressInfo).port));
    });
  const tlsPort = await listen(tls, opts.tlsPort);
  const httpPort = await listen(http, opts.httpPort);
  return {
    tlsPort,
    httpPort,
    close: () =>
      new Promise((r) => {
        for (const s of live) s.destroy();
        tls.close(() => http.close(() => r()));
      }),
  };
}
