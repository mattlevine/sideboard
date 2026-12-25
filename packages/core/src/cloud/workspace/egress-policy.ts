import { isIP } from 'node:net';

/**
 * What uid `agent` may reach (docs/system/self-hosted-cloud.md §2.5): the
 * public web, by name, over HTTP and HTTPS on ports 80 and 443. There is no
 * allowlist. The stub resolver answers every name with the proxy's address,
 * and the proxy refuses anything that is not a public name, or resolves to a
 * private or reserved address.
 */

/** The stub resolver's one answer to every A query; the transparent proxy listens here. */
export const SENTINEL_V4 = '127.10.0.1';
export const STUB_V4 = '127.0.0.53';
/** Fly's internal resolver: the one private destination besides 8791, for uids `sideboard` and `egress` only. */
export const FLY_RESOLVER = 'fdaa::3';

/** Name suffixes that only a local or private-network resolver answers. */
export const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan'];

/**
 * A name that could be on the public web: dotted, not an address in any
 * spelling, and not a private suffix. What it resolves to is checked
 * separately, at the proxy.
 */
export function publicName(name: string): boolean {
  const n = name.toLowerCase().replace(/\.$/, '');
  if (n.length > 253 || !/^([a-z0-9_-]+\.)+[a-z0-9-]+$/.test(n)) return false;
  if (/^(\d+|0x[0-9a-f]*)$/.test(n.slice(n.lastIndexOf('.') + 1))) return false; // 10.0.0.1, 127.1, 0x7f.0x1
  return !PRIVATE_SUFFIXES.some((s) => n.endsWith(s));
}

// ── Private and reserved ranges (§2.5, S2 check 18) ─────────────────────────

const V4_BLOCKED: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

function v4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0);
}

function v4Blocked(ip: string): boolean {
  const n = v4ToInt(ip);
  return V4_BLOCKED.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) === (v4ToInt(base) & mask);
  });
}

/** Expand an IPv6 address to 8 groups of 16 bits, or null. */
function v6Groups(ip: string): number[] | null {
  let addr = ip.toLowerCase().split('%')[0]!;
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(addr);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    addr = `${addr.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const parts = addr.split('::');
  if (parts.length > 2) return null;
  const parse = (s: string) => (s ? s.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)) : []);
  const head = parse(parts[0]!);
  const tail = parts.length === 2 ? parse(parts[1]!) : [];
  const fill = parts.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...Array<number>(fill).fill(0), ...tail];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g)) ? groups : null;
}

/** True for any address the proxy must never connect to. Unparseable is blocked. */
export function isForbiddenAddress(ip: string): boolean {
  const kind = isIP(ip.split('%')[0]!);
  if (kind === 4) return v4Blocked(ip);
  if (kind !== 6) return true;
  const g = v6Groups(ip);
  if (!g) return true;
  if (g.slice(0, 6).every((x) => x === 0)) return true; // ::/96: ::, ::1 and IPv4-compatible
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return v4Blocked(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`); // ::ffff:0:0/96
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return true; // 64:ff9b::/96
  // Forms that carry an IPv4 address inside them, so a DNS answer cannot smuggle a private one.
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true; // 64:ff9b:1::/48
  if (g[0] === 0x2002 || (g[0] === 0x2001 && g[1] === 0)) return true; // 6to4 2002::/16, Teredo 2001::/32
  if (g[0] === 0x100 && g.slice(1, 4).every((x) => x === 0)) return true; // 100::/64 discard
  if ((g[0]! & 0xffc0) === 0xfec0) return true; // fec0::/10, site-local
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7, including Fly's fdaa::/16
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((g[0]! & 0xff00) === 0xff00) return true; // ff00::/8
  return false;
}
