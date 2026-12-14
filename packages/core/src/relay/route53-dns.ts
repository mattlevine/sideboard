import { createHash, createHmac } from 'node:crypto';
import type { DnsProvider } from './dns-provider.js';

/**
 * Route 53 for the MCP edge's ACME TXT records: the hosted zone is
 * `mac.sideboard.build`, delegated from GoDaddy with two NS records, so the
 * relay's credential reaches nothing else in sideboard.build. Its IAM policy
 * should allow only `ChangeResourceRecordSets` on TXT records named
 * `_acme-challenge.*.<zone>` and `ListResourceRecordSets` on that zone
 * (docs/system/deploy.md "MCP edge"). Signed with SigV4 here; no AWS SDK.
 */

const HOST = 'route53.amazonaws.com';
const REGION = 'us-east-1';
const SERVICE = 'route53';
const API = '/2013-04-01';
const POLL_MS = 3000;
const CHANGE_TIMEOUT_MS = 90_000;

const fqdn = (name: string) => name.replace(/\.$/, '');
const sha256Hex = (data: string) => createHash('sha256').update(data).digest('hex');
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();

/** RFC 3986 encoding as SigV4 wants it (`encodeURIComponent` leaves !'()* alone). */
const uriEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export type SigV4Credentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string };

/**
 * AWS Signature Version 4 headers for one request. `path` is already
 * URI-encoded; `query` keys and values are raw.
 */
export function signV4(input: {
  method: string;
  host: string;
  path: string;
  query?: Record<string, string>;
  body?: string;
  region: string;
  service: string;
  credentials: SigV4Credentials;
  now?: Date;
}): Record<string, string> {
  const amzDate = (input.now ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const headers: Record<string, string> = { host: input.host, 'x-amz-date': amzDate };
  if (input.credentials.sessionToken) headers['x-amz-security-token'] = input.credentials.sessionToken;
  const names = Object.keys(headers).sort();
  const query = Object.entries(input.query ?? {})
    .map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`)
    .sort()
    .join('&');
  const canonical = [
    input.method,
    input.path,
    query,
    names.map((n) => `${n}:${headers[n]!.trim()}\n`).join(''),
    names.join(';'),
    sha256Hex(input.body ?? ''),
  ].join('\n');
  const scope = `${date}/${input.region}/${input.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${input.credentials.secretAccessKey}`, date), input.region), input.service), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  const { host: _host, ...rest } = headers;
  return {
    ...rest,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  };
}

const xmlEscape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);

export function route53Dns(opts: {
  hostedZoneId: string;
  credentials: SigV4Credentials;
  fetchImpl?: typeof fetch;
  /** How often to ask whether a change reached every Route 53 server (tests shorten it). */
  pollMs?: number;
}): DnsProvider {
  const f = opts.fetchImpl ?? fetch;
  const zone = opts.hostedZoneId.replace(/^\/?hostedzone\//, '');
  const rrset = `${API}/hostedzone/${uriEncode(zone)}/rrset`;
  const call = async (method: 'GET' | 'POST', path: string, query?: Record<string, string>, body?: string): Promise<string> => {
    const headers = signV4({ method, host: HOST, path, query, body, region: REGION, service: SERVICE, credentials: opts.credentials });
    const qs = query ? `?${new URLSearchParams(query).toString()}` : '';
    const res = await f(`https://${HOST}${path}${qs}`, {
      method,
      headers: { ...headers, ...(body ? { 'content-type': 'application/xml' } : {}) },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Route 53 ${res.status}: ${/<Message>([^<]*)<\/Message>/.exec(text)?.[1] ?? text.slice(0, 200)}`);
    return text;
  };
  const change = (action: 'UPSERT' | 'DELETE', name: string, values: string[]) =>
    call(
      'POST',
      rrset,
      undefined,
      `<?xml version="1.0" encoding="UTF-8"?><ChangeResourceRecordSetsRequest xmlns="https://route53.amazonaws.com/doc/2013-04-01/"><ChangeBatch><Changes><Change><Action>${action}</Action><ResourceRecordSet><Name>${xmlEscape(fqdn(name))}.</Name><Type>TXT</Type><TTL>60</TTL><ResourceRecords>${values
        .map((v) => `<ResourceRecord><Value>${xmlEscape(v)}</Value></ResourceRecord>`)
        .join('')}</ResourceRecords></ResourceRecordSet></Change></Changes></ChangeBatch></ChangeResourceRecordSetsRequest>`,
    );
  return {
    async setTxt(name, value) {
      const xml = await change('UPSERT', name, [`"${value}"`]);
      // PENDING until every Route 53 server has it; the CA must not look before then.
      const id = /<Id>\/change\/([^<]+)<\/Id>/.exec(xml)?.[1];
      for (let waited = 0; id && waited < CHANGE_TIMEOUT_MS; waited += opts.pollMs ?? POLL_MS) {
        if (/<Status>INSYNC<\/Status>/.test(await call('GET', `${API}/change/${uriEncode(id)}`))) return;
        await new Promise((r) => setTimeout(r, opts.pollMs ?? POLL_MS));
      }
      if (id) throw new Error('Route 53 did not finish publishing the record in time');
    },
    async clearTxt(name) {
      // DELETE must name the record's current values exactly, so read them first.
      const xml = await call('GET', rrset, { name: `${fqdn(name)}.`, type: 'TXT', maxitems: '1' });
      const set = /<ResourceRecordSet>([\s\S]*?)<\/ResourceRecordSet>/.exec(xml)?.[1] ?? '';
      if (/<Name>([^<]*)<\/Name>/.exec(set)?.[1]?.toLowerCase() !== `${fqdn(name)}.`.toLowerCase()) return;
      const values = [...set.matchAll(/<Value>([^<]*)<\/Value>/g)].map((m) => m[1]!.replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
      if (values.length) await change('DELETE', name, values);
    },
  };
}

