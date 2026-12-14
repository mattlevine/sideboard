import { describe, expect, it } from 'vitest';
import { route53Dns, signV4 } from './route53-dns.js';

// AWS's published SigV4 test suite (get-vanilla, get-vanilla-query-order-key-case).
const SUITE = {
  host: 'example.amazonaws.com',
  region: 'us-east-1',
  service: 'service',
  credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
  now: new Date('2015-08-30T12:36:00Z'),
};

describe('signV4', () => {
  it('matches the AWS test suite', () => {
    expect(signV4({ ...SUITE, method: 'GET', path: '/' }).authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    );
    expect(signV4({ ...SUITE, method: 'GET', path: '/', query: { Param2: 'value2', Param1: 'value1' } }).authorization).toContain(
      'Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500',
    );
  });
});

describe('route53Dns', () => {
  const NAME = '_acme-challenge.m-abcdefghjkmn.mac.sideboard.build';
  function fake(responses: string[]) {
    const calls: Array<{ method: string; url: string; body?: string; auth: string }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ method: init.method!, url, body: init.body as string | undefined, auth: (init.headers as Record<string, string>).authorization });
      return new Response(responses.shift() ?? '<ok/>', { status: 200 });
    }) as unknown as typeof fetch;
    return { calls, dns: route53Dns({ hostedZoneId: '/hostedzone/Z123', credentials: { accessKeyId: 'AK', secretAccessKey: 'SK' }, fetchImpl, pollMs: 1 }) };
  }

  it('upserts one quoted TXT value for the name, signed for route53, and waits until it is in sync', async () => {
    const { calls, dns } = fake([
      '<ChangeResourceRecordSetsResponse><ChangeInfo><Id>/change/C1</Id><Status>PENDING</Status></ChangeInfo></ChangeResourceRecordSetsResponse>',
      '<GetChangeResponse><ChangeInfo><Status>PENDING</Status></ChangeInfo></GetChangeResponse>',
      '<GetChangeResponse><ChangeInfo><Status>INSYNC</Status></ChangeInfo></GetChangeResponse>',
    ]);
    await dns.setTxt(NAME, 'digest_value-123');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'GET']);
    expect(calls[1]!.url).toBe('https://route53.amazonaws.com/2013-04-01/change/C1');
    expect(calls[0]!.url).toBe('https://route53.amazonaws.com/2013-04-01/hostedzone/Z123/rrset');
    expect(calls[0]!.body).toContain('<Action>UPSERT</Action>');
    expect(calls[0]!.body).toContain(`<Name>${NAME}.</Name><Type>TXT</Type>`);
    expect(calls[0]!.body).toContain('<Value>&quot;digest_value-123&quot;</Value>');
    expect(calls[0]!.auth).toMatch(/\/us-east-1\/route53\/aws4_request, SignedHeaders=host;x-amz-date, Signature=[0-9a-f]{64}$/);
  });

  it('clears by deleting the exact current values, and does nothing when the record is gone', async () => {
    const found = `<ListResourceRecordSetsResponse><ResourceRecordSets><ResourceRecordSet><Name>${NAME}.</Name><Type>TXT</Type><ResourceRecords><ResourceRecord><Value>&quot;old&quot;</Value></ResourceRecord></ResourceRecords></ResourceRecordSet></ResourceRecordSets></ListResourceRecordSetsResponse>`;
    const { calls, dns } = fake([found]);
    await dns.clearTxt(NAME);
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    expect(calls[0]!.url).toContain(`name=${encodeURIComponent(`${NAME}.`)}`);
    expect(calls[1]!.body).toContain('<Action>DELETE</Action>');
    expect(calls[1]!.body).toContain('<Value>&quot;old&quot;</Value>');

    // Route 53 lists from the name onward: a different next record means ours is gone.
    const other = found.replace(`<Name>${NAME}.</Name>`, '<Name>_acme-challenge.m-zzzzzzzzzzzz.mac.sideboard.build.</Name>');
    const second = fake([other]);
    await second.dns.clearTxt(NAME);
    expect(second.calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('surfaces the Route 53 error message', async () => {
    const fetchImpl = (async () =>
      new Response('<ErrorResponse><Error><Message>User is not authorized</Message></Error></ErrorResponse>', { status: 403 })) as unknown as typeof fetch;
    const dns = route53Dns({ hostedZoneId: 'Z123', credentials: { accessKeyId: 'AK', secretAccessKey: 'SK' }, fetchImpl });
    await expect(dns.setTxt(NAME, 'x')).rejects.toThrow('Route 53 403: User is not authorized');
  });
});
