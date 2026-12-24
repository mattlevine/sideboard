import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import type { SignInAddresses } from '../integrations/mcp-oauth-secure.js';
import type { CloudMcpServerValue } from './mcp-item.js';
import { isForbiddenAddress } from './workspace/egress-policy.js';

/**
 * Which MCP servers can run in the cloud
 * (docs/system/self-hosted-cloud.md §23.4, slice M1).
 *
 * A server at `localhost` or on a private network is reachable only from the
 * Mac. Sent to the cloud host, its address would name **the host's** own
 * loopback or private network. So the Mac never sends one, and the host
 * refuses one: at push, when it reads its vault, and again for the address
 * each connection actually resolves to (a public name can point anywhere).
 */

/** Name suffixes that only a local resolver answers. */
const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan'];

let testExempt: ReadonlySet<string> = new Set();

/**
 * Tests only: the cloud suites' MCP upstreams listen on loopback. Production
 * code never calls this.
 */
export function exemptMcpHostsForTests(hosts: string[]): void {
  testExempt = new Set(hosts);
}

function hostOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

/**
 * Why this URL cannot be used from the cloud, judged by its text alone, or
 * null. `new URL` has already turned every spelling of an IPv4 address
 * (`127.1`, `2130706433`, `0x7f000001`) into dotted form.
 */
export function localMcpUrlReason(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'not a URL';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'not an http URL';
  const host = hostOf(url);
  if (testExempt.has(host)) return null;
  if (isIP(host)) return isForbiddenAddress(host) ? 'a localhost or private-network address' : null;
  // A name with no dot (`localhost`, `nas`) resolves only through this machine or its network.
  if (!host.includes('.') || PRIVATE_SUFFIXES.some((s) => host.endsWith(s))) return 'a localhost or private-network name';
  return null;
}

/** Proxies that answer DNS with stand-in addresses (Surge, Clash) use this range; it says nothing about the server. */
const FAKE_IP = /^198\.1[89]\./;

/** What this Mac's resolver says about a server's name. A failed lookup says nothing: it is not `public`. */
export type AddressVerdict = 'public' | 'private' | 'unresolved';

const privateOnMac = (address: string) => !FAKE_IP.test(address) && isForbiddenAddress(address);

/**
 * On the Mac: what does this server's name resolve to here? `private` is a
 * tailnet or split-horizon name. An IP literal is judged by its text
 * ({@link localMcpUrlReason}), so there is nothing to look up.
 */
export async function mcpAddressVerdict(raw: string): Promise<AddressVerdict> {
  let host: string;
  try {
    host = hostOf(new URL(raw));
  } catch {
    return 'unresolved';
  }
  if (isIP(host) || testExempt.has(host)) return 'public';
  const found = await new Promise<LookupAddress[]>((resolve) => dnsLookup(host, { all: true }, (err, addresses) => resolve(err ? [] : addresses)));
  if (found.length === 0) return 'unresolved';
  return found.some((a) => privateOnMac(a.address)) ? 'private' : 'public';
}

export class PrivateAddressError extends Error {
  constructor(host: string, why: string) {
    super(`Refused: ${host} is ${why}. A cloud host does not connect to it.`);
    this.name = 'PrivateAddressError';
  }
}

/** `net`'s lookup, refusing the whole name when any address it has is refused. The socket connects to these addresses. */
const lookupRefusing = (refused: (address: string) => boolean): LookupFunction => (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    const done = callback as (err: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void;
    if (err) return done(err);
    const found = addresses as LookupAddress[];
    if (!testExempt.has(hostname) && found.some((a) => refused(a.address))) return done(new PrivateAddressError(hostname, 'a name for a private address'));
    if ((options as { all?: boolean }).all) return done(null, found);
    done(null, found[0]!.address, found[0]!.family);
  });
};

export const publicLookup: LookupFunction = lookupRefusing(isForbiddenAddress);

// Their own pools: a socket opened by unchecked code must never be reused here.
const httpAgent = new HttpAgent({ keepAlive: true });
const httpsAgent = new HttpsAgent({ keepAlive: true });

/**
 * `fetch` for the cloud host's requests to an MCP server and its
 * authorization server: public addresses only, pinned to what was resolved.
 * A redirect is returned, never followed. `lookup` is for tests.
 */
export function publicOnlyFetch(input: string | URL, init: RequestInit = {}, lookup: LookupFunction = publicLookup): Promise<Response> {
  return new Promise((resolve, reject) => {
    const url = new URL(String(input));
    const why = localMcpUrlReason(url.href);
    if (why) return reject(new PrivateAddressError(url.hostname, why));
    const headers = new Headers(init.headers);
    headers.set('accept-encoding', 'identity'); // nothing here decompresses
    let body: Buffer | null = null;
    if (init.body instanceof URLSearchParams) {
      if (!headers.has('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
      body = Buffer.from(init.body.toString());
    } else if (typeof init.body === 'string' || init.body instanceof Uint8Array) body = Buffer.from(init.body);
    else if (init.body != null) return reject(new TypeError('unsupported request body'));
    if (body) headers.set('content-length', String(body.length));
    const method = (init.method ?? 'GET').toUpperCase();
    const secure = url.protocol === 'https:';
    const options: RequestOptions = {
      method,
      headers: Object.fromEntries(headers),
      agent: secure ? httpsAgent : httpAgent,
      lookup,
      ...(init.signal ? { signal: init.signal } : {}),
    };
    const unusable = (what: string) => new Error(`${url.hostname} answered with ${what}.`);
    const onResponse = (res: IncomingMessage) => {
      // This runs outside the promise: anything thrown here (a status no `Response` holds) would take down the process.
      try {
        const status = res.statusCode ?? 502;
        const out = new Headers();
        for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) out.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
        const empty = method === 'HEAD' || status === 204 || status === 205 || status === 304;
        if (empty) res.resume();
        resolve(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), { status, headers: out }));
      } catch {
        res.destroy();
        reject(unusable(`an unusable response (status ${res.statusCode})`));
      }
    };
    const req = secure ? httpsRequest(url, options, onResponse) : httpRequest(url, options, onResponse);
    req.on('error', reject);
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      reject(unusable('a protocol upgrade'));
    });
    req.end(body ?? undefined);
  });
}

const macLookup = lookupRefusing(privateOnMac);

/**
 * The address policy for the cloud's second sign-in, on the Mac: every URL the
 * server or its authorization server names is checked before it is used, and
 * each request connects only to the addresses just checked. A redirect comes
 * back to the caller, which checks its target the same way.
 */
export const cloudSignInAddresses: SignInAddresses = {
  async check(url) {
    const host = new URL(String(url)).hostname;
    const why = localMcpUrlReason(String(url));
    if (why) throw new PrivateAddressError(host, why);
    const verdict = await mcpAddressVerdict(String(url));
    if (verdict !== 'public') throw new PrivateAddressError(host, verdict === 'private' ? 'a name for a private address' : 'a name that did not resolve');
  },
  send: (input, init) => publicOnlyFetch(input as string | URL, init, macLookup),
};

/**
 * Why a pushed server cannot run in the cloud, or null: its own address, and
 * the sign-in endpoints its grant names, which the host would also call.
 */
export function localMcpItemReason(value: CloudMcpServerValue): string | null {
  const server = localMcpUrlReason(value.url);
  if (server) return `its address is ${server}`;
  const grant = value.grant;
  if (!grant) return null;
  for (const url of [grant.authorizationServerUrl, grant.metadata?.token_endpoint, grant.metadata?.revocation_endpoint]) {
    const why = typeof url === 'string' ? localMcpUrlReason(url) : null;
    if (why) return `its sign-in endpoint is ${why}`;
  }
  return null;
}
