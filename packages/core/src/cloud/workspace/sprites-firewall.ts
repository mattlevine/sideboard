import { SENTINEL_V4, STUB_V4 } from './egress-policy.js';
import { GATEWAY_ROUTE } from './gateway-route.js';

/**
 * The workspace firewall inside a Sprite (docs/system/self-hosted-cloud.md
 * §21.5, §21.7, T3f). The platform policy, outside the VM, decides which
 * names any traffic may reach; this layer decides **which uid** may send what:
 *
 * - `agent`: the stub (127.0.0.53:53), the egress proxy (127.10.0.1:80/443),
 *   the gateway route (127.10.0.2:80), and loopback among its own processes
 *   (dev servers, test suites), **except every listener the platform had on
 *   loopback at boot**: its DNS on 127.0.0.1:53, the `s2dial` target behind
 *   `sprite.internal`, the `s2fly` 6PN proxy, and anything else it runs.
 * - `sideboard`: DNS to the platform resolver and HTTPS out (the host's
 *   public route is an allowed name in the platform policy).
 * - `egress`: the same, plus HTTP and HTTPS out, and loopback answers.
 * - `sbgw`: only `sprite.internal` (matched by `ct original`, because the
 *   platform DNATs it to loopback before this hook), and loopback answers.
 * - every service uid (sideboard, agent, egress): nothing in 198.18.0.0/15
 *   (`sprite.internal` and service grants), nothing on the platform's loopback
 *   listeners, nothing in `fdaa::/16`.
 * - root: unrestricted. The Sprite's disk is served to root over the network
 *   (`s2nbd`), and the supervisor's watchdog needs the control socket.
 *
 * Input: loopback and replies only. The default `http` service that routes
 * the Sprite's URL to port 8080 cannot be deleted (T14); its connections
 * arrive on eth0 and are dropped, so an agent's dev server is never served there.
 */

export type SpritesFirewallSpec = {
  uids: { sideboard: number; agent: number; egress: number; sbgw: number };
  /** Loopback listeners the platform had before any service started (`ss -Hltnu`), plus the DNAT targets. */
  platformLoopback: { addr: '127.0.0.1' | '::1'; port: number; proto: 'tcp' | 'udp' }[];
  /** The DNAT target of `sprite.internal` (`table ip s2dial`): only `sbgw` reaches it. */
  dialPort: number | null;
};

/** `ss -Hltnu` rows on loopback: what the platform runs there before any of ours start. */
export function parseLoopbackListeners(ss: string): SpritesFirewallSpec['platformLoopback'] {
  const out: SpritesFirewallSpec['platformLoopback'] = [];
  for (const line of ss.split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5) continue;
    const proto = cols[0] === 'tcp' ? 'tcp' : cols[0] === 'udp' ? 'udp' : null;
    const m = /^(127\.0\.0\.1|\[::1\]):(\d+)$/.exec(cols[4]!);
    if (!proto || !m) continue;
    out.push({ addr: m[1] === '127.0.0.1' ? '127.0.0.1' : '::1', port: Number(m[2]), proto });
  }
  return out;
}

/** The loopback port a platform DNAT table sends to (`nft list table ip s2dial` / `ip6 s2fly`). */
export function dnatPort(nftTable: string): number | null {
  const m = /dnat to (?:127\.0\.0\.1|\[::1\]):(\d+)/.exec(nftTable);
  return m ? Number(m[1]) : null;
}

/**
 * No `log` statement: the Sprite kernel has no nftables log expression (ENOENT
 * on load, measured in phase 3), so one would keep the whole ruleset, and with
 * it the supervisor, from starting. Drops are counted instead.
 */
export function spritesRuleset(spec: SpritesFirewallSpec): string {
  const { sideboard, agent, egress, sbgw } = spec.uids;
  const svc = `{ ${sideboard}, ${agent}, ${egress} }`;
  const net = `{ ${sideboard}, ${egress} }`;
  const platform = [...spec.platformLoopback];
  if (spec.dialPort && !platform.some((p) => p.port === spec.dialPort && p.addr === '127.0.0.1')) platform.push({ addr: '127.0.0.1', port: spec.dialPort, proto: 'tcp' });
  const lines: string[] = [
    'table inet sideboard {}',
    'delete table inet sideboard',
    'table inet sideboard {',
    '  chain input {',
    '    type filter hook input priority 0; policy drop;',
    '    iif "lo" accept',
    '    ct state established,related accept',
    '    counter drop',
    '  }',
    '  chain forward {',
    '    type filter hook forward priority 0; policy drop;',
    '  }',
    '  chain output {',
    '    type filter hook output priority 0; policy drop;',
    '    ct state established,related accept',
    '    meta skuid 0 accept',
    // sbgw: sprite.internal only, by its original destination; then nothing but answers on loopback.
    // After the platform's DNAT the hook sees 127.0.0.1:<dial>; only the original tuple says sprite.internal:80.
    `    meta skuid ${sbgw} ct original ip daddr 198.18.0.0/15 ct original proto-dst 80 accept`,
    `    meta skuid ${sbgw} oif "lo" ip daddr ${GATEWAY_ROUTE.host} accept`,
    // The platform resolver, so the route can look `sprite.internal` up before each use (a fake-IP name, gateway-route.ts).
    `    meta skuid ${sbgw} ip daddr 127.0.0.1 meta l4proto { tcp, udp } th dport 53 accept`,
    `    meta skuid ${sbgw} drop`,
    // Every service uid: never sprite.internal, service grants, the 6PN proxy, or a platform loopback listener.
    `    meta skuid ${svc} ct original ip daddr 198.18.0.0/15 counter drop`,
    `    meta skuid ${svc} ip6 daddr fdaa::/16 counter drop`,
    // sideboard and egress resolve through the platform's resolver; it is the one platform listener they may use.
    `    meta skuid ${net} ip daddr 127.0.0.1 meta l4proto { tcp, udp } th dport 53 accept`,
  ];
  for (const p of platform) lines.push(`    meta skuid ${svc} ${p.addr === '::1' ? 'ip6' : 'ip'} daddr ${p.addr} ${p.proto} dport ${p.port} counter drop`);
  lines.push(
    // agent: the stub, the proxy, the gateway route, its own loopback.
    `    meta skuid ${agent} ip daddr ${STUB_V4} meta l4proto { tcp, udp } th dport 53 accept`,
    `    meta skuid ${agent} ip daddr ${SENTINEL_V4} tcp dport { 80, 443 } accept`,
    `    meta skuid ${agent} ip daddr ${GATEWAY_ROUTE.host} tcp dport ${GATEWAY_ROUTE.port} accept`,
    `    meta skuid ${agent} ip daddr 127.0.0.1 accept`,
    `    meta skuid ${agent} ip6 daddr ::1 accept`,
    `    meta skuid ${agent} counter drop`,
    // sideboard and egress: HTTPS out (the platform policy decides which names).
    `    meta skuid ${net} tcp dport 443 accept`,
    `    meta skuid ${egress} tcp dport 80 accept`,
    `    meta skuid ${egress} oif "lo" accept`,
    '    counter drop',
    '  }',
    '}',
    '',
  );
  return lines.join('\n');
}

/** Nameservers from a resolv.conf, without the egress stub (a resolv.conf this supervisor already rewrote). */
export function platformResolvers(conf: string): string[] {
  const servers = conf.split('\n').map((l) => /^\s*nameserver\s+(\S+)/.exec(l)?.[1]).filter((x): x is string => Boolean(x) && x !== '127.0.0.53');
  return servers.length ? servers : ['127.0.0.1']; // the platform resolver on every Sprite measured
}
