/**
 * Where the relay publishes ACME DNS-01 TXT records for Macs' MCP hostnames.
 * Only the relay holds the DNS credential; a Mac asks for its own name only
 * (`edge-http.ts`). Sideboard's relay uses Route 53 (`route53-dns.ts`) for the
 * delegated zone `mac.sideboard.build`, so its credential reaches nothing else in
 * sideboard.build. Cloudflare suits a self-hosted relay with a zone of its own;
 * `challtestsrv` is Pebble's test DNS for the local end-to-end.
 */
export interface DnsProvider {
  setTxt(name: string, value: string): Promise<void>;
  clearTxt(name: string): Promise<void>;
}

const fqdn = (name: string) => name.replace(/\.$/, '');

export function cloudflareDns(opts: { apiToken: string; zoneId: string; fetchImpl?: typeof fetch }): DnsProvider {
  const f = opts.fetchImpl ?? fetch;
  const base = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(opts.zoneId)}/dns_records`;
  const call = async (url: string, init: RequestInit = {}) => {
    const res = await f(url, {
      ...init,
      headers: { authorization: `Bearer ${opts.apiToken}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json().catch(() => null)) as { success?: boolean; result?: unknown; errors?: unknown } | null;
    if (!res.ok || !body?.success) throw new Error(`Cloudflare DNS ${res.status}: ${JSON.stringify(body?.errors ?? null)}`);
    return body.result;
  };
  return {
    async setTxt(name, value) {
      await call(base, { method: 'POST', body: JSON.stringify({ type: 'TXT', name: fqdn(name), content: value, ttl: 60 }) });
    },
    async clearTxt(name) {
      const rows = (await call(`${base}?type=TXT&name=${encodeURIComponent(fqdn(name))}`)) as Array<{ id: string }>;
      for (const row of rows ?? []) await call(`${base}/${row.id}`, { method: 'DELETE' });
    },
  };
}

/** Pebble's `pebble-challtestsrv` management API (local testing only). */
export function challTestSrvDns(opts: { managementUrl: string; fetchImpl?: typeof fetch }): DnsProvider {
  const f = opts.fetchImpl ?? fetch;
  const post = async (path: string, body: unknown) => {
    const res = await f(`${opts.managementUrl.replace(/\/$/, '')}${path}`, { method: 'POST', body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`challtestsrv ${path}: HTTP ${res.status}`);
  };
  return {
    setTxt: (name, value) => post('/set-txt', { host: `${fqdn(name)}.`, value }),
    clearTxt: (name) => post('/clear-txt', { host: `${fqdn(name)}.` }),
  };
}
