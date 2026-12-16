import { BlockList, isIP } from 'node:net';

/**
 * A tiny evaluator for the nftables subset the workspace rulesets use
 * (workspace/sprites-firewall.ts), so the in-process half of a check can ask
 * "what happens to this packet from this uid" without a kernel. It reads the
 * `output` chain top to bottom and returns the first verdict, or the chain's
 * policy. Supported matches: `meta skuid N|{…}`, `ip|ip6 daddr A|CIDR|{…}`,
 * `ct original ip daddr …`, `meta l4proto {…}`, `tcp|udp|th dport N|{…}`,
 * `oif "lo"`; `ct state established,related` never matches a new packet;
 * `counter`, `limit …` and `log …` are ignored. Anything else throws, so a
 * rule this cannot read fails the test instead of passing it.
 */

/** `origDaddr`/`origDport`: the conntrack original tuple, before the platform's DNAT. */
export type Packet = { uid: number; daddr: string; origDaddr?: string; origDport?: number; proto: 'tcp' | 'udp'; dport: number; oif?: string; iif?: string };

function chain(ruleset: string, name: string): { policy: string; rules: string[] } {
  const start = ruleset.indexOf(`chain ${name} {`);
  if (start < 0) throw new Error(`no chain ${name}`);
  const body = ruleset.slice(start, ruleset.indexOf('\n  }', start)).split('\n').slice(1).map((l) => l.trim()).filter(Boolean);
  const head = body.shift()!;
  const policy = /policy (\w+);/.exec(head)?.[1];
  if (!policy) throw new Error('no policy');
  return { policy, rules: body };
}

function set(token: string, rest: string[]): string[] {
  if (token !== '{') return [token.replace(/,$/, '')];
  const out: string[] = [];
  for (let t = rest.shift(); t !== undefined && t !== '}'; t = rest.shift()) for (const x of t.split(',')) if (x) out.push(x);
  return out;
}

function inAddr(addr: string, items: string[]): boolean {
  const fam = isIP(addr) === 6 ? 'ipv6' : 'ipv4';
  return items.some((i) => {
    const [base, bits] = i.split('/');
    if (isIP(base!) !== isIP(addr)) return false;
    const b = new BlockList();
    if (bits) b.addSubnet(base!, Number(bits), fam);
    else b.addAddress(base!, fam);
    return b.check(addr, fam);
  });
}

export function verdict(ruleset: string, p: Packet, chainName = 'output'): 'accept' | 'drop' {
  const c = chain(ruleset, chainName);
  for (const rule of c.rules) {
    const t = rule.replace(/"[^"]*"/g, (q) => q.replace(/\s/g, '_')).split(/\s+/);
    let match = true;
    let v: 'accept' | 'drop' | null = null;
    while (t.length && match) {
      const w = t.shift()!;
      if (w === 'meta' && t[0] === 'skuid') match = set((t.shift(), t.shift()!), t).map(Number).includes(p.uid);
      else if (w === 'meta' && t[0] === 'l4proto') match = set((t.shift(), t.shift()!), t).includes(p.proto);
      else if ((w === 'ip' || w === 'ip6') && t[0] === 'daddr') {
        t.shift();
        const neg = (t[0] as string) === '!=' ? Boolean(t.shift()) : false;
        const hit = isIP(p.daddr) === (w === 'ip' ? 4 : 6) && inAddr(p.daddr, set(t.shift()!, t));
        match = neg ? isIP(p.daddr) === (w === 'ip' ? 4 : 6) && !hit : hit;
      } else if (w === 'ct' && t[0] === 'original') {
        t.shift();
        const field = t.shift();
        if (field === 'proto-dst') match = set(t.shift()!, t).map(Number).includes(p.origDport ?? p.dport);
        else if ((field === 'ip' || field === 'ip6') && t.shift() === 'daddr') match = inAddr(p.origDaddr ?? p.daddr, set(t.shift()!, t));
        else throw new Error(`nft-eval cannot read ct original ${field} in: ${rule}`);
      } else if (w === 'ct' && t[0] === 'state') {
        t.shift();
        t.shift();
        match = false;
      } else if ((w === 'tcp' || w === 'udp' || w === 'th') && t[0] === 'dport') {
        t.shift();
        match = (w === 'th' || w === p.proto) && set(t.shift()!, t).map(Number).includes(p.dport);
      } else if (w === 'oif') match = t.shift() === `"${p.oif ?? 'eth0'}"`.replace(/\s/g, '_');
      else if (w === 'iif') match = t.shift() === `"${p.iif ?? 'eth0'}"`.replace(/\s/g, '_');
      else if (w === 'counter') continue;
      else if (w === 'limit') t.splice(0, 2);
      else if (w === 'log') t.splice(0, 2);
      else if (w === 'accept' || w === 'drop') v = w;
      else throw new Error(`nft-eval cannot read "${w}" in: ${rule}`);
    }
    if (match && v) return v;
  }
  return c.policy === 'accept' ? 'accept' : 'drop';
}
