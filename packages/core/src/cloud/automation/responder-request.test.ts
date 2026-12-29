import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { exemptMcpHostsForTests } from '../mcp-address.js';
import { parseResponderConfig } from './responder-config.js';
import { buildRequest, sendRequest } from './responder-request.js';
import { supabaseAccountBan, vercelAddressBlock } from './responder-templates.js';
import type { ResponderRequest } from './responder-types.js';

const request = (over: Partial<ResponderRequest> = {}): ResponderRequest => ({
  method: 'POST',
  url: 'https://api.example.com/v1/block/{value}?ip={value}',
  headers: { authorization: 'Bearer {key}' },
  body: JSON.stringify({ ip: '{value}', note: "seen '{value}' today" }),
  ...over,
});

const action = (run: ResponderRequest, over: Record<string, unknown> = {}) => ({
  name: 'block',
  description: 'Block it.',
  value: 'address',
  run,
  undo: null,
  keyName: 'vendor',
  maxPerAlert: 1,
  maxPerDay: 2,
  ...over,
});

const config = (over: Record<string, unknown> = {}) => ({
  model: 'a-model',
  actions: [action(request())],
  lookups: [],
  protected: { addresses: [], accounts: [], keys: [] },
  maxCallsPerDay: 10,
  mode: 'act',
  ...over,
});

const refused = (run: Partial<ResponderRequest>, over: Record<string, unknown> = {}) =>
  expect(() => parseResponderConfig(config({ actions: [action(request(run), over)] }))).toThrow(/Responder config refused/);

describe('the config', () => {
  it('passes a plain one', () => {
    expect(parseResponderConfig(config()).actions[0]!.name).toBe('block');
  });

  it('lets no slot reach the host, the headers, a query name or a body’s structure', () => {
    refused({ url: 'https://{value}/v1/block' });
    refused({ url: 'https://{value}.example.com/v1/block' });
    refused({ url: 'https://api.example.com:{value}/v1' });
    refused({ url: 'https://user:{value}@api.example.com/v1' });
    refused({ url: 'https://api.example.com/v1?{value}=1' });
    refused({ url: 'https://api.example.com/v1#{value}' });
    refused({ url: 'https://api.example.com/{key}/{value}' });
    refused({ url: 'https://api.example.com/{other}/{value}' });
    refused({ headers: { authorization: 'Bearer {key}', 'x-ip': '{value}' } });
    refused({ headers: { authorization: 'Bearer {key}', host: 'other.example.com' } });
    refused({ headers: { authorization: 'Bearer {key}', 'x-note': 'a\r\nx-more: 1' } });
    refused({ headers: {} });
    refused({ body: '{"ip": {value}}' });
    refused({ body: 'ip={value}' });
    refused({ body: JSON.stringify({ '{value}': true }) });
    refused({ body: JSON.stringify({ query: 'select 1 from bans where ip = {value}' }) });
    refused({ body: JSON.stringify({ token: '{key}', ip: '{value}' }) });
  });

  it('refuses plain http, private hosts, deleting, and a request that ignores the value', () => {
    refused({ url: 'http://api.example.com/{value}' });
    refused({ url: 'https://127.0.0.1/{value}' });
    refused({ url: 'https://10.1.2.3/{value}' });
    refused({ url: 'https://metadata.internal/{value}' });
    refused({ url: 'https://intranet/{value}' });
    refused({ method: 'DELETE' });
    refused({ url: 'https://api.example.com/v1/disable-all', body: null });
  });

  it('refuses a protected account or key that no value could match', () => {
    const listed = (accounts: string[], keys: string[]) => () => parseResponderConfig(config({ protected: { addresses: [], accounts, keys } }));
    const id = '0b0e7c1a-2222-4333-8444-555566667777';
    for (const entry of ['owner@example.com', `${id} `, `{${id}}`, `urn:uuid:${id}`, 'administrator']) {
      expect(listed([entry], []), entry).toThrow(/is not a account id|is not an account id/);
      expect(listed([], [entry]), entry).toThrow(/is not a key id/);
    }
    expect(listed([id.toUpperCase()], ['key_team0002'])).not.toThrow();
  });

  it('refuses the whole config for one bad part', () => {
    for (const over of [
      { mode: 'auto' },
      { protected: { addresses: ['the office'], accounts: [], keys: [] } },
      { protected: { addresses: [], accounts: [] } },
      { extra: true },
      { actions: [action(request(), { maxPerDay: -1 })] },
      { actions: [action(request(), { maxperalert: 9 })] },
      { actions: [action(request()), action(request())] },
      { lookups: [{ name: 'l', description: '', value: 'address', run: request({ method: 'PATCH' }), keyName: 'vendor', maxPerAlert: 1 }] },
    ]) {
      expect(() => parseResponderConfig(config(over)), JSON.stringify(over)).toThrow(/Responder config refused/);
    }
  });
});

describe('filling a request', () => {
  it('escapes the value in the path and query and keeps the body’s shape', () => {
    const { url, init } = buildRequest(request(), { value: '2001:db8::5', record: 'ra1' }, 'k-0123456789');
    expect(url).toBe('https://api.example.com/v1/block/2001%3Adb8%3A%3A5?ip=2001%3Adb8%3A%3A5');
    expect(JSON.parse(init.body as string)).toEqual({ ip: '2001:db8::5', note: "seen '2001:db8::5' today" });
    expect(init.headers).toEqual({ authorization: 'Bearer k-0123456789' });
  });

  it('cannot be walked out of its place even by a value nothing checked', () => {
    const hostile = 'x/../../admin?all=1&ip=9#"},"ban":false,{"a":"';
    const { url, init } = buildRequest(request(), { value: hostile, record: 'ra1' }, 'k-0123456789');
    const parsed = new URL(url);
    expect(parsed.host).toBe('api.example.com');
    expect(parsed.pathname.split('/')).toHaveLength(4);
    expect([...parsed.searchParams.keys()]).toEqual(['ip']);
    expect(Object.keys(JSON.parse(init.body as string))).toEqual(['ip', 'note']);
    expect(() => buildRequest(request(), { value: '..', record: 'ra1' }, 'k-0123456789')).toThrow(/where the request goes/);
  });

  it('takes only a plain field from a response, and no key that is not one line', () => {
    const undo = request({ url: 'https://api.example.com/v1/rules/{result.id}', body: null });
    const slots = (result: unknown) => ({ value: '203.0.113.5', record: 'ra1', result });
    expect(buildRequest(undo, slots({ id: 'rule_1' }), 'k-0123456789').url).toBe('https://api.example.com/v1/rules/rule_1');
    for (const result of [{}, { id: '..' }, { id: 'a/b' }, { id: { x: 1 } }, { id: 'a b' }, null]) {
      expect(() => buildRequest(undo, slots(result), 'k-0123456789'), JSON.stringify(result)).toThrow(/no usable/);
    }
    for (const key of ['', 'a\r\nhost: b', 'with space']) expect(() => buildRequest(request(), slots({}), key)).toThrow(/key/);
  });
});

describe('sending', () => {
  let server: Server | null = null;
  const hits: string[] = [];
  afterEach(() => {
    server?.close();
    server = null;
    hits.length = 0;
    exemptMcpHostsForTests([]);
  });

  const listen = async (): Promise<string> => {
    server = createServer((req, res) => {
      hits.push(req.url!);
      if (req.url === '/moved') res.writeHead(302, { location: '/elsewhere' }).end();
      else if (req.url === '/big') res.end('x'.repeat(5000));
      else res.end('{"ok":true}');
    });
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  it('does not connect to a private address', async () => {
    const at = await listen();
    expect(await sendRequest({ url: `${at}/ok`, init: {} }, 1024)).toMatchObject({ ok: false });
    expect(hits).toEqual([]);
  });

  it('follows no redirect and keeps nothing of an answer past the limit', async () => {
    const at = await listen();
    exemptMcpHostsForTests(['127.0.0.1']);
    expect(await sendRequest({ url: `${at}/moved`, init: {} }, 1024)).toMatchObject({ ok: false, why: expect.stringContaining('redirect') });
    expect(hits).toEqual(['/moved']);
    expect(await sendRequest({ url: `${at}/big`, init: {} }, 1024)).toEqual({ ok: false, unknown: true, why: 'the answer is larger than 1 KB' });
    expect(await sendRequest({ url: `${at}/ok`, init: {} }, 1024)).toEqual({ ok: true, status: 200, text: '{"ok":true}' });
  });
});

describe('templates', () => {
  it('blocks in the live Vercel config, never the draft, and publishes nothing', () => {
    const block = vercelAddressBlock({ keyName: 'vercel', projectId: 'prj_example1', teamId: 'team_example1' });
    for (const r of [block.run, block.undo!, block.undoFind!.request]) expect(r.url).not.toMatch(/draft|activate/);
    const { url, init } = buildRequest(block.run, { value: '203.0.113.5', record: 'ra1' }, 'tok-0123456789');
    expect(url).toBe('https://api.vercel.com/v1/security/firewall/config?projectId=prj_example1&teamId=team_example1');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body as string)).toEqual({ action: 'ip.insert', id: null, value: { hostname: '*', ip: '203.0.113.5', action: 'deny', notes: 'sideboard ra1' } });
    expect(() => vercelAddressBlock({ keyName: 'vercel', projectId: 'a&teamId=other', teamId: 'team_example1' })).toThrow();
  });

  it('bans and unbans a Supabase account', () => {
    const ban = supabaseAccountBan({ keyName: 'supabase', projectRef: 'abcdefghijklmnopqrst' });
    const id = '0b0e7c1a-2222-4333-8444-555566667777';
    const run = buildRequest(ban.run, { value: id, record: 'ra1' }, 'sb_secret_example');
    expect(run.url).toBe(`https://abcdefghijklmnopqrst.supabase.co/auth/v1/admin/users/${id}`);
    expect(run.init.headers).toEqual({ apikey: 'sb_secret_example', 'content-type': 'application/json' });
    expect(run.init.body).toBe('{"ban_duration":"876000h"}');
    expect(buildRequest(ban.undo!, { value: id, record: 'ra1' }, 'sb_secret_example').init.body).toBe('{"ban_duration":"none"}');
    expect(supabaseAccountBan({ keyName: 's', projectRef: 'abcdefghij', legacyServiceRole: true }).run.headers.authorization).toBe('Bearer {key}');
    expect(() => supabaseAccountBan({ keyName: 's', projectRef: 'evil.example.com/x' })).toThrow();
  });
});
