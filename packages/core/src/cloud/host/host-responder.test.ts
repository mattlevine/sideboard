import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { vercelAddressBlock } from '../automation/responder-templates.js';
import type { ResponderActionRecord } from '../automation/responder-types.js';
import type { CloudHost } from './cloud-host.js';
import type { HostState } from './host-admission.js';
import { createResponder, responderControls, type ResponderHost, type ResponderRun } from './host-responder.js';
import { responderEntries, responderKeys, setResponderKeys } from './host-responder-store.js';
import { CloudHostStore } from './host-store.js';

const KEY = 'resp-secret-0123456789';
const AUTO = 'auto1';
const OUTPUT = 'failed sign-ins from 203.0.113.5 and 198.51.100.77 for acct_000123 (from 203.0.113.6, 203.0.113.7)';

type Call = { method: string; url: string; body: string | null; headers: Record<string, string> };

let dir: string;
let vaultKey: Buffer;
let store: CloudHostStore;
let state: HostState;
let clock: number;
let lists: string[];
let calls: Call[];
let answer: (call: Call) => Response | Promise<Response>;

const host: ResponderHost = {
  get hostState() {
    return state;
  },
  get store() {
    return store;
  },
  now: () => clock,
  opts: {
    get lists() {
      return lists;
    },
  },
};

const send = async (url: string, init: RequestInit): Promise<Response> => {
  const call: Call = { method: init.method!, url, body: (init.body as string) ?? null, headers: init.headers as Record<string, string> };
  calls.push(call);
  return answer(call);
};

const block = {
  name: 'block',
  description: 'Block an address.',
  value: 'address',
  run: { method: 'POST', url: 'https://api.example.com/blocks', headers: { authorization: 'Bearer {key}' }, body: '{"ip":"{value}"}' },
  undo: { method: 'PATCH', url: 'https://api.example.com/blocks/{result.id}', headers: { authorization: 'Bearer {key}' }, body: '{"active":false}' },
  keyName: 'vendor',
  maxPerAlert: 2,
  maxPerDay: 3,
};
/** `block`, with a read that says whether it is in force. */
const checked = {
  ...block,
  inForce: { request: { method: 'GET', url: 'https://api.example.com/blocked/{value}', headers: { authorization: 'Bearer {key}' }, body: null }, until: 'until' },
};
const inForceAnswer = (call: Call): Response => Response.json(call.method === 'GET' ? { until: '2099-01-01T00:00:00Z' } : { id: `rule_${calls.length}` });
const sends = () => calls.filter((c) => c.method !== 'GET');
const logins = {
  name: 'logins',
  description: 'Accounts an address signed in to.',
  value: 'address',
  run: { method: 'GET', url: 'https://api.example.com/logins?ip={value}', headers: { authorization: 'Bearer {key}' }, body: null },
  keyName: 'vendor',
  maxPerAlert: 2,
};
const account = {
  name: 'account',
  description: 'One account.',
  value: 'account',
  run: { method: 'GET', url: 'https://api.example.com/accounts/{value}', headers: { authorization: 'Bearer {key}' }, body: null },
  keyName: 'vendor',
  maxPerAlert: 5,
};

const config = (over: Record<string, unknown> = {}) => ({
  model: 'a-model',
  actions: [block],
  lookups: [logins, account],
  protected: { addresses: ['198.51.100.0/24'], accounts: [], keys: [] },
  maxCallsPerDay: 10,
  mode: 'act',
  ...over,
});

const run = (over: Partial<ResponderRun> = {}) =>
  createResponder(host, { config: config(), keys: responderKeys(store, AUTO), output: OUTPUT, automationId: AUTO, send, ...over })!;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'responder-'));
  vaultKey = randomBytes(32);
  store = new CloudHostStore(dir, vaultKey);
  state = 'serving';
  clock = 1_800_000_000_000;
  lists = ['automations'];
  calls = [];
  answer = () => Response.json({ id: `rule_${calls.length}` });
  setResponderKeys(store, AUTO, { vendor: { secret: KEY, id: 'key_resp0001' } });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the gate', () => {
  it('takes a real cloud host', () => {
    const fits = (real: CloudHost): ResponderHost => real;
    expect(typeof fits).toBe('function');
  });

  it('runs nothing unless the host lists automations and is serving', async () => {
    lists = [];
    expect(createResponder(host, { config: config(), keys: {}, output: OUTPUT, automationId: AUTO, send })).toBeNull();
    for (const held of ['hold', 'locked', 'booting', 'draining', 'stopped'] as const) {
      lists = ['automations'];
      state = held;
      expect(createResponder(host, { config: config(), keys: {}, output: OUTPUT, automationId: AUTO, send })).toBeNull();
    }
  });

  it('stops answering the moment the host is held', async () => {
    const responder = run();
    state = 'hold';
    expect(await responder.tools.act('block', '203.0.113.5', 'x')).toMatchObject({ state: 'refused' });
    expect(await responder.tools.lookup('logins', '203.0.113.5')).toMatchObject({ ok: false });
    await expect(responderControls(host, { send }).approve('ra1')).rejects.toThrow(/not running/);
    expect(responderControls(host).records()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('gives the model two tools and no way to approve or undo', () => {
    expect(Object.keys(run().tools).sort()).toEqual(['act', 'lookup']);
  });
});

describe('acting', () => {
  it('sends the fixed request with the key, and keeps a record', async () => {
    const pushed: string[] = [];
    const responder = run({ onRecord: (r) => pushed.push(r.state) });
    const record = await responder.tools.act('block', '203.0.113.5', 'repeated failures');
    expect(record).toMatchObject({ state: 'done', canUndo: true, value: '203.0.113.5', reason: 'repeated failures' });
    expect(calls).toEqual([{ method: 'POST', url: 'https://api.example.com/blocks', body: '{"ip":"203.0.113.5"}', headers: { authorization: `Bearer ${KEY}` } }]);
    expect(responder.records()).toEqual([record]);
    expect(pushed).toEqual(['done']);
  });

  it.each([
    ['a value the output never held', 'block', '203.0.113.99', /not in the output/],
    ['a part of a value it held', 'block', '203.0.113.50', /not in the output/],
    ['a protected address', 'block', '198.51.100.77', /protected/],
    ['a private address', 'block', '10.0.0.1', /public/],
    ['a range', 'block', '203.0.113.0/24', /not one IP/],
    ['an action nobody defined', 'delete_everything', '203.0.113.5', /no action/],
  ])('refuses %s without a request', async (_name, action, value, why) => {
    const record = await run().tools.act(action, value, 'because');
    expect(record).toMatchObject({ state: 'refused', canUndo: false, detail: expect.stringMatching(why) });
    expect(calls).toEqual([]);
  });

  it('refuses when the key is not on the host', async () => {
    expect(await run({ keys: {} }).tools.act('block', '203.0.113.5', 'x')).toMatchObject({ state: 'refused', detail: expect.stringContaining('vendor') });
    expect(calls).toEqual([]);
  });

  it('never acts on another automation’s responder key, or a value holding a piece of a key', async () => {
    setResponderKeys(store, 'auto2', { other: { secret: 'other-secret-987654321', id: 'key_other0002' } });
    const disable = { ...block, name: 'disable', value: 'key', undo: null };
    const responder = run({ config: config({ actions: [disable] }), output: `key_other0002 key_resp0001 zz-${KEY.slice(0, 14)}` });
    for (const value of ['key_other0002', 'key_resp0001', `zz-${KEY.slice(0, 14)}`]) {
      expect((await responder.tools.act('disable', value, 'x')).state, value).toBe('refused');
    }
    expect(calls).toEqual([]);
  });

  it('calls a redirect after a write possibly done', async () => {
    answer = () => new Response(null, { status: 303, headers: { location: '/done' } });
    expect((await run().tools.act('block', '203.0.113.5', 'x')).detail).toContain('may still have happened');
  });

  it('throws on a config that does not pass, before anything is sent', () => {
    expect(() => run({ config: config({ mode: 'whatever' }) })).toThrow(/Responder config refused/);
  });

  it('sends once when asked twice', async () => {
    const responder = run();
    const [a, b] = await Promise.all([responder.tools.act('block', '203.0.113.5', 'x'), responder.tools.act('block', '203.0.113.5', 'y')]);
    expect(a).toEqual(b);
    expect(calls).toHaveLength(1);
  });

  it('holds what is over the cap for the person, however the asks are raced', async () => {
    const responder = run({ alert: 'one' });
    const made = await Promise.all(['203.0.113.5', '203.0.113.6', '203.0.113.7'].map((v) => responder.tools.act('block', v, 'x')));
    expect(made.map((r) => r.state)).toEqual(['done', 'done', 'asking']);
    expect(made[2]!.detail).toBe('over the cap for one alert');
    // The same alert again, after a restart: the log still counts it.
    const restarted = run({ alert: 'one', output: `${OUTPUT} 203.0.113.11` });
    expect(await restarted.tools.act('block', '203.0.113.11', 'x')).toMatchObject({ state: 'asking', detail: 'over the cap for one alert' });
    // Another alert has its own count, and the day's cap is shared.
    const next = run({ output: 'again from 203.0.113.8 and 203.0.113.9' });
    expect((await next.tools.act('block', '203.0.113.8', 'x')).state).toBe('done');
    expect(await next.tools.act('block', '203.0.113.9', 'x')).toMatchObject({ state: 'asking', detail: 'over the cap for one day' });
    clock += 25 * 3_600_000;
    expect((await run({ output: 'later 203.0.113.10' }).tools.act('block', '203.0.113.10', 'x')).state).toBe('done');
    expect(calls).toHaveLength(4);
  });

  it('answers with a block still in force instead of sending a second, until it is undone', async () => {
    answer = inForceAnswer;
    const as = (over: Record<string, unknown> = {}) => config({ actions: [{ ...checked, ...over }] });
    const first = await run({ config: as() }).tools.act('block', '203.0.113.5', 'x');
    const later = run({ config: as({ description: 'Reworded.', maxPerDay: 9 }), output: 'again 203.0.113.5' });
    const held = { ...first, detail: 'already in force, checked with the vendor just now, so nothing new was sent' };
    expect(await later.tools.act('block', '203.0.113.5', 'y')).toEqual(held);
    expect(later.records()).toEqual([first]);
    expect(sends()).toHaveLength(1);
    await responderControls(host, { send }).undo(first.id);
    const again = await run({ config: as(), output: 'once more 203.0.113.5' }).tools.act('block', '203.0.113.5', 'x');
    expect(again).toMatchObject({ state: 'done' });
    expect(again.id).not.toBe(first.id);
    expect(sends()).toHaveLength(3);
    // Somewhere else to send it is a different block.
    const elsewhere = { ...block, run: { ...block.run, url: 'https://other.example.com/blocks' } };
    await run({ config: config({ actions: [elsewhere] }) }).tools.act('block', '203.0.113.5', 'x');
    expect(sends()).toHaveLength(4);
  });

  it('sends one block for a run that overlaps another, or spells the address differently', async () => {
    let land: (res: Response) => void = () => {};
    answer = () => new Promise<Response>((done) => (land = done));
    const output = 'from 2001:db8::5, also written 2001:DB8::5';
    const one = run({ config: config({ actions: [checked] }), output }).tools.act('block', '2001:db8::5', 'x');
    const two = await run({ config: config({ actions: [checked] }), output, alert: 'other' }).tools.act('block', '2001:DB8::5', 'x');
    expect(two).toMatchObject({ value: '2001:db8::5', detail: 'sent; the outcome is not known' });
    land(Response.json({ id: 'rule_1' }));
    const sent = await one;
    answer = inForceAnswer;
    expect(await run({ config: config({ actions: [checked] }), output }).tools.act('block', '2001:DB8::5', 'x')).toMatchObject({ id: sent.id, state: 'done' });
    expect(sends()).toHaveLength(1);
  });

  it('leaves a ban undoable when the host stops before the answer, and has said so', async () => {
    const ban = {
      ...block,
      name: 'ban',
      value: 'account',
      run: { ...block.run, url: 'https://api.example.com/accounts/{value}/ban', body: null },
      undo: { ...block.undo, url: 'https://api.example.com/accounts/{value}/unban' },
    };
    answer = () => new Promise<Response>(() => {});
    const said: ResponderActionRecord[] = [];
    void run({ config: config({ actions: [ban] }), onRecord: (r) => said.push(r) }).tools.act('ban', 'acct_000123', 'x');
    expect(said).toEqual([expect.objectContaining({ state: 'failed', detail: 'sent; the outcome is not known', canUndo: true })]);
    store.close();
    store = new CloudHostStore(dir, vaultKey);
    answer = () => Response.json({});
    expect(await responderControls(host, { send }).undo(said[0]!.id)).toMatchObject({ state: 'undone' });
    expect(calls.at(-1)).toMatchObject({ url: 'https://api.example.com/accounts/acct_000123/unban' });
  });

  it('stops keeping refusals and asks past a limit', async () => {
    const values = Array.from({ length: 40 }, (_, i) => `203.0.113.${100 + i}`);
    const responder = run({ config: config({ mode: 'ask' }), output: values.join(' ') });
    for (const v of values) await responder.tools.act('block', v, 'x');
    const kept = responderEntries(store, AUTO).map((e) => e.record.state);
    expect(kept.filter((s) => s === 'asking')).toHaveLength(10);
    expect(kept.filter((s) => s === 'refused')).toHaveLength(20);
    expect(calls).toEqual([]);
  });

  it('records a failure without the key, and does not call a redirect or a lost answer done', async () => {
    answer = () => new Response(`${'x'.repeat(190)}${KEY}`, { status: 401 });
    const failed = await run().tools.act('block', '203.0.113.5', `the key is ${KEY}`);
    expect(failed).toMatchObject({ state: 'failed', canUndo: false });
    expect(JSON.stringify(failed)).not.toContain(KEY.slice(0, 8));
    answer = () => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example.com/' } });
    expect(await run().tools.act('block', '203.0.113.6', 'x')).toMatchObject({ state: 'failed', detail: expect.stringContaining('redirect') });
    answer = () => {
      throw new Error('socket hang up');
    };
    expect(await run({ output: 'from 203.0.113.7' }).tools.act('block', '203.0.113.7', 'x')).toMatchObject({ state: 'failed', detail: expect.stringContaining('may still have happened') });
    expect(calls).toHaveLength(3);
  });

  it('does not send what it cannot record', async () => {
    const responder = run();
    store.close();
    await expect(responder.tools.act('block', '203.0.113.5', 'x')).rejects.toThrow(/nothing is written/);
    expect(calls).toEqual([]);
  });
});

describe('lookups', () => {
  const found = '0b0e7c1a-2222-4333-8444-555566667777';
  const further = '9d8c7b6a-1111-4222-8333-444455556666';
  const ban = { ...block, name: 'ban', value: 'account', undo: null };

  it('counts an answer about an output value as evidence, one step only', async () => {
    answer = (call) => (call.url.includes('logins') ? Response.json({ accounts: [found] }) : call.method === 'GET' ? Response.json({ linked: further }) : Response.json({}));
    const responder = run({ config: config({ actions: [ban] }) });
    expect((await responder.tools.act('ban', further, 'x')).state).toBe('refused');
    expect(await responder.tools.lookup('account', found)).toMatchObject({ ok: false });
    expect(await responder.tools.lookup('logins', '203.0.113.5')).toEqual({ ok: true, text: `{"accounts":["${found}"]}` });
    // A found value may be looked up, but what that says is not evidence.
    expect((await responder.tools.lookup('account', found)).ok).toBe(true);
    expect((await responder.tools.lookup('account', further)).ok).toBe(false);
    expect((await run({ config: config({ actions: [ban] }), alert: 'two' }).tools.act('ban', further, 'x')).state).toBe('refused');
    expect((await responder.tools.lookup('logins', '203.0.113.6')).ok).toBe(true);
    expect(await responder.tools.lookup('logins', '203.0.113.7')).toEqual({ ok: false, text: 'refused: that lookup has reached its limit for this alert' });
  });

  it('acts on a value a lookup found, asked again after a refusal', async () => {
    answer = (call) => Response.json(call.method === 'GET' ? { accounts: [found] } : {});
    const responder = run({ config: config({ actions: [ban] }) });
    expect((await responder.tools.act('ban', found, 'x')).state).toBe('refused');
    await responder.tools.lookup('logins', '203.0.113.5');
    expect(await responder.tools.act('ban', found, 'x')).toMatchObject({ state: 'done', canUndo: false });
  });

  it('hides a key echoed cut short, and vault values', async () => {
    const vaulted = 'vault-value-abcdef123456';
    store.saveVault({ v: 1, items: [{ id: 'env::T', project: '', name: 'T', kind: 'env', version: 1, value: vaulted, cloudOnly: true }] });
    answer = () => Response.json({ a: KEY.slice(0, -1), b: vaulted });
    const responder = run();
    expect((await responder.tools.lookup('logins', '203.0.113.5')).text).toBe('{"a":"[key]","b":"[key T]"}');
    expect((await responder.tools.act('block', '203.0.113.5', `saw ${vaulted}`)).reason).toBe('saw [key T]');
  });

  it('keeps its count across a restart, and returns nothing to a host held meanwhile', async () => {
    const one = config({ lookups: [{ ...logins, maxPerAlert: 1 }] });
    expect((await run({ config: one }).tools.lookup('logins', '203.0.113.5')).ok).toBe(true);
    expect((await run({ config: one }).tools.lookup('logins', '203.0.113.5')).ok).toBe(false);
    answer = () => {
      state = 'hold';
      return Response.json({ accounts: [] });
    };
    expect(await run().tools.lookup('logins', '203.0.113.6')).toEqual({ ok: false, text: 'the responder is not running on this host' });
    expect(calls).toHaveLength(2);
  });

  it('never shows the key, and takes no evidence from a failed or oversized answer', async () => {
    answer = () => Response.json({ echo: `Bearer ${KEY}` });
    expect((await run().tools.lookup('logins', '203.0.113.5')).text).toBe('{"echo":"Bearer [key vendor]"}');
    answer = () => new Response(JSON.stringify({ accounts: [found], pad: 'x'.repeat(70_000) }));
    const responder = run({ config: config({ actions: [ban] }) });
    expect((await responder.tools.lookup('logins', '203.0.113.5')).ok).toBe(false);
    expect((await responder.tools.act('ban', found, 'x')).state).toBe('refused');
  });
});

describe('the person', () => {
  it('approves what is waiting, once', async () => {
    const asked = await run({ config: config({ mode: 'ask' }) }).tools.act('block', '203.0.113.5', 'x');
    expect(asked).toMatchObject({ state: 'asking', detail: 'every action waits for you' });
    expect(calls).toEqual([]);
    const controls = responderControls(host, { send });
    const [a, b] = await Promise.all([controls.approve(asked.id), controls.approve(asked.id)]);
    expect([a.state, b.state]).toContain('done');
    expect(calls).toHaveLength(1);
    expect((await controls.approve(asked.id)).state).toBe('done');
    expect(calls).toHaveLength(1);
  });

  it('cannot approve what has since been protected or changed', async () => {
    const asked = await run({ config: config({ mode: 'ask' }) }).tools.act('block', '203.0.113.5', 'x');
    run({ config: config({ mode: 'ask', protected: { addresses: ['203.0.113.0/24'], accounts: [], keys: [] } }) });
    expect(await responderControls(host, { send }).approve(asked.id)).toMatchObject({ state: 'refused', detail: 'a protected address' });
    const again = await run({ config: config({ mode: 'ask' }), output: 'from 203.0.113.6' }).tools.act('block', '203.0.113.6', 'x');
    run({ config: config({ actions: [{ ...block, run: { ...block.run, url: 'https://other.example.com/blocks' } }] }) });
    expect(await responderControls(host, { send }).approve(again.id)).toMatchObject({ state: 'refused', detail: 'the action changed since it was asked' });
    expect(calls).toEqual([]);
  });

  it('undoes once, with the field the response named', async () => {
    const done = await run().tools.act('block', '203.0.113.5', 'x');
    const controls = responderControls(host, { send });
    await Promise.all([controls.undo(done.id), controls.undo(done.id)]);
    expect(calls.slice(1)).toEqual([expect.objectContaining({ method: 'PATCH', url: 'https://api.example.com/blocks/rule_1', body: '{"active":false}' })]);
    expect(controls.records(AUTO)[0]).toMatchObject({ state: 'undone', canUndo: false });
    await controls.undo(done.id);
    expect(calls).toHaveLength(2);
  });

  it('cannot undo what is still being sent', async () => {
    let land: (res: Response) => void = () => {};
    answer = () => new Promise<Response>((done) => (land = done));
    const vercel = vercelAddressBlock({ keyName: 'vendor', projectId: 'prj_example1', teamId: 'team_example1' });
    const acting = run({ config: config({ actions: [vercel] }) }).tools.act(vercel.name, '203.0.113.5', 'x');
    const [waiting] = responderControls(host, { send }).records(AUTO);
    await responderControls(host, { send }).undo(waiting!.id);
    expect(calls).toHaveLength(1);
    land(Response.json({}));
    expect((await acting).state).toBe('done');
  });

  it('has the undo on record before it leaves, and says when it may have happened', async () => {
    const done = await run().tools.act('block', '203.0.113.5', 'x');
    let during: string | null = null;
    answer = () => {
      during = responderEntries(store, AUTO)[0]!.record.detail;
      throw new Error('socket hang up');
    };
    const after = await responderControls(host, { send }).undo(done.id);
    expect(during).toBe('undo sent; the outcome is not known');
    expect(after.detail).toContain('may still have happened');
  });

  it('keeps an undo that failed open', async () => {
    const done = await run().tools.act('block', '203.0.113.5', 'x');
    answer = () => new Response('no', { status: 500 });
    expect(await responderControls(host, { send }).undo(done.id)).toMatchObject({ state: 'done', canUndo: true, detail: expect.stringContaining('undo failed') });
  });

  it('unblocks only the Vercel rule this action made', async () => {
    const vercel = vercelAddressBlock({ keyName: 'vendor', projectId: 'prj_example1', teamId: 'team_example1' });
    let note = '';
    answer = (call) => {
      if (call.body?.includes('ip.insert')) note = (JSON.parse(call.body) as { value: { notes: string } }).value.notes;
      return call.method === 'GET'
        ? Response.json({ ips: [{ id: 'ip_theirs', ip: '203.0.113.5', notes: 'by hand' }, { id: 'ip_ours', ip: '203.0.113.5', notes: note }] })
        : Response.json({});
    };
    const done = await run({ config: config({ actions: [vercel] }) }).tools.act(vercel.name, '203.0.113.5', 'x');
    expect(done).toMatchObject({ state: 'done', canUndo: true });
    const controls = responderControls(host, { send });
    expect((await controls.undo(done.id)).state).toBe('undone');
    expect(JSON.parse(calls.at(-1)!.body!)).toEqual({ action: 'ip.remove', id: 'ip_ours', value: null });
  });

  it('sends nothing when the Vercel rule is already gone', async () => {
    const vercel = vercelAddressBlock({ keyName: 'vendor', projectId: 'prj_example1', teamId: 'team_example1' });
    answer = (call) => Response.json(call.method === 'GET' ? { ips: [{ id: 'ip_theirs', notes: 'by hand' }] } : {});
    const done = await run({ config: config({ actions: [vercel] }) }).tools.act(vercel.name, '203.0.113.5', 'x');
    expect(await responderControls(host, { send }).undo(done.id)).toMatchObject({ state: 'done', detail: 'undo failed: nothing from this action is there to undo' });
    expect(calls.map((c) => c.method)).toEqual(['PATCH', 'GET']);
  });
});

describe('what stays on the host', () => {
  it('is sealed, outside the vault, and wiped by Lock', async () => {
    await run().tools.act('block', '203.0.113.5', 'x');
    for (const name of readdirSync(dir).filter((n) => n.startsWith('responder'))) {
      const text = readFileSync(join(dir, name), 'utf8');
      expect(text).not.toContain(KEY);
      expect(text).not.toContain('203.0.113.5');
    }
    expect(JSON.stringify(store.vault())).not.toContain(KEY);
    store.wipeSecrets();
    expect(readdirSync(dir).filter((n) => n.startsWith('responder'))).toEqual([]);
  });

  it('moves to a new vault key with the rest', () => {
    const older = randomBytes(32);
    const newer = randomBytes(32);
    rmSync(join(dir, 'responder-keys.json'));
    setResponderKeys(new CloudHostStore(dir, older), 'auto2', { vendor: { secret: KEY } });
    const after = new CloudHostStore(dir, newer);
    after.adoptOlderKeys([older]);
    expect(responderKeys(after, 'auto2')).toEqual({ vendor: { secret: KEY } });
  });

  it('takes no short key and no odd automation id', () => {
    expect(() => setResponderKeys(store, AUTO, { vendor: { secret: 'abc' } })).toThrow();
    expect(() => setResponderKeys(store, '__proto__', { vendor: { secret: KEY } })).toThrow();
  });
});
