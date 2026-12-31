import { FLY_RESOLVER, SENTINEL_V4, STUB_V4 } from './egress-policy.js';
import { ROUTER_PORT } from './wire.js';

/**
 * The workspace machine's firewall (docs/system/self-hosted-cloud.md §2.4,
 * §2.5), installed by root before any other process starts. Uids
 * `sideboard`, `agent` and `egress` cannot change it: they have no
 * CAP_NET_ADMIN (S2 check 10).
 *
 * Output, by uid:
 * - `agent`: the stub resolver (127.0.0.53:53) and the proxy (127.10.0.1:80
 *   and :443). 127.0.0.1 and ::1 are allowed too, for the agent's own dev
 *   servers and test suites; no other uid listens there (a proposed
 *   amendment to §2.5, which lists only the stub and the proxy). Everything else, direct IPs, other ports (SSH
 *   included), UDP and other resolvers, is dropped and logged.
 * - `sideboard-run` (a prompt run's approved command): the stub and the proxy.
 * - `sideboard`: the cloud host's 8791 and Fly's resolver (fdaa::3:53).
 * - `egress`: the same two, plus TCP 80 and 443 to public addresses.
 * - `root`: loopback only.
 * - Every other private address is unreachable from every uid.
 *
 * Input: loopback and replies only. A workspace accepts no connection on
 * the private network, so a neighbour that flushed its own rules still
 * cannot reach it (T2b).
 *
 * IPv6 neighbor discovery, both ways, and nothing else of ICMPv6: Fly's 6PN
 * is IPv6, and without ND the neighbor cache expires about two minutes after
 * boot and the machine loses its private network (§16, "S2 on the Fly
 * fixture"). Only router solicitation and advertisement and neighbor
 * solicitation and advertisement (types 133–136), each with hop limit 255,
 * which RFC 4861 §6.1, §7.1 requires and which no routed packet can carry,
 * so each one is from or to this link. Router advertisements also need a
 * link-local source (RFC 4861 §6.1.2), and what goes out goes only to
 * link-local or link-scope multicast addresses (`fe80::/10`, `ff02::/16`).
 * Redirects (137), echo and every other type stay dropped.
 */

export type FirewallSpec = {
  /** The cloud host's private address(es); on Fly, `<name>-host.internal` resolved by root at boot. */
  hostAddresses: string[];
  /** 8791 on Fly; the e2e's router listens wherever the test put it. */
  hostPort?: number;
  resolver?: string;
  /** Tests can name another resolver (the e2e's stand-in) for uids `sideboard` and `egress`. */
  extraResolvers?: string[];
  /** `runner`: a prompt run's approved command (run-folder-command.ts). */
  uids: { sideboard: number; agent: number; egress: number; runner?: number };
};

export const V4_PRIVATE = '{ 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/4, 240.0.0.0/4 }';
export const V6_PRIVATE = '{ ::/96, ::ffff:0:0/96, 64:ff9b::/96, 64:ff9b:1::/48, 100::/64, 2001::/32, 2002::/16, fc00::/7, fe80::/10, fec0::/10, ff00::/8 }';

/**
 * Neighbor discovery in (RA, NS, NA) and out (RS, NS, NA), link-scoped by hop limit 255. An RA must come from
 * a link-local router. Out, only to link-local and link-scope multicast addresses: solicited-node and
 * all-routers multicast, and unicast probes and answers to a link-local neighbor (Fly's router is `fe80::1`).
 */
export const ND_IN = [
  '    ip6 saddr fe80::/10 ip6 hoplimit 255 icmpv6 type nd-router-advert accept',
  '    ip6 hoplimit 255 icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert } accept',
];
export const ND_OUT = ['    ip6 daddr { fe80::/10, ff02::/16 } ip6 hoplimit 255 icmpv6 type { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert } accept'];

function family(addr: string): 'ip' | 'ip6' {
  return addr.includes(':') ? 'ip6' : 'ip';
}

export function workspaceRuleset(spec: FirewallSpec): string {
  const { sideboard, agent, egress, runner } = spec.uids;
  const resolvers = [spec.resolver ?? FLY_RESOLVER, ...(spec.extraResolvers ?? [])];
  const svc = `{ ${sideboard}, ${egress} }`;
  const lines: string[] = [
    // Only this table is replaced: other tables (Docker's embedded-DNS NAT in the e2e) stay, and cannot loosen a drop here.
    'table inet sideboard {}',
    'delete table inet sideboard',
    'table inet sideboard {',
    '  chain input {',
    '    type filter hook input priority 0; policy drop;',
    '    iif "lo" accept',
    '    ct state established,related accept',
    ...ND_IN,
    '    limit rate 5/second log prefix "sb-in-drop " drop',
    '  }',
    '  chain forward {',
    '    type filter hook forward priority 0; policy drop;',
    '  }',
    '  chain output {',
    '    type filter hook output priority 0; policy drop;',
    '    ct state established,related accept',
    ...ND_OUT,
    // agent: the stub and the proxy, and loopback among its own processes.
    `    meta skuid ${agent} ip daddr ${STUB_V4} udp dport 53 accept`,
    `    meta skuid ${agent} ip daddr ${STUB_V4} tcp dport 53 accept`,
    `    meta skuid ${agent} ip daddr ${SENTINEL_V4} tcp dport { 80, 443 } accept`,
    `    meta skuid ${agent} ip daddr { ${STUB_V4}, ${SENTINEL_V4} } drop`,
    `    meta skuid ${agent} ip daddr 127.0.0.1 accept`,
    `    meta skuid ${agent} ip6 daddr ::1 accept`,
    `    meta skuid ${agent} limit rate 5/second log prefix "sb-agent-drop " drop`,
    `    meta skuid ${agent} drop`,
  ];
  // runner: what the agent reaches outside the machine, and nothing on loopback but that.
  if (runner !== undefined) {
    lines.push(
      `    meta skuid ${runner} ip daddr ${STUB_V4} udp dport 53 accept`,
      `    meta skuid ${runner} ip daddr ${STUB_V4} tcp dport 53 accept`,
      `    meta skuid ${runner} ip daddr ${SENTINEL_V4} tcp dport { 80, 443 } accept`,
      `    meta skuid ${runner} drop`,
    );
  }
  for (const host of spec.hostAddresses) lines.push(`    meta skuid ${svc} ${family(host)} daddr ${host} tcp dport ${spec.hostPort ?? ROUTER_PORT} accept`);
  for (const r of resolvers) {
    lines.push(`    meta skuid ${svc} ${family(r)} daddr ${r} udp dport 53 accept`);
    lines.push(`    meta skuid ${svc} ${family(r)} daddr ${r} tcp dport 53 accept`);
  }
  // A loopback resolver behind NAT (Docker's 127.0.0.11) is matched by its original destination.
  for (const r of spec.extraResolvers ?? []) lines.push(`    meta skuid ${svc} meta l4proto { tcp, udp } ct original ${family(r)} daddr ${r} ct original proto-dst 53 accept`);
  lines.push(
    // The stub and the proxy answer the agent on loopback; the workspace host uses no loopback service.
    `    meta skuid ${egress} oif "lo" accept`,
    `    meta skuid ${egress} ip daddr != ${V4_PRIVATE} tcp dport { 80, 443 } accept`,
    `    meta skuid ${egress} ip6 daddr != ${V6_PRIVATE} tcp dport { 80, 443 } accept`,
    '    meta skuid 0 oif "lo" accept',
    '    limit rate 5/second log prefix "sb-out-drop " drop',
    '  }',
    '}',
    '',
  );
  return lines.join('\n');
}
