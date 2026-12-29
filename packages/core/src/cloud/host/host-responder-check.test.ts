import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { supabaseAccountBan, vercelAddressBlock } from '../automation/responder-templates.js';
import type { ResponderActionRecord } from '../automation/responder-types.js';
import { createResponder, responderControls, type ResponderHost, type ResponderRun } from './host-responder.js';
import { setResponderKeys, responderKeys } from './host-responder-store.js';
import { CloudHostStore } from './host-store.js';

const AUTO = 'auto1';
const OUTPUT = 'refused requests from 203.0.113.5 for 00000000-0000-4000-8000-000000000001';

type Call = { method: string; url: string };

let dir: string;
let store: CloudHostStore;
let clock: number;
let calls: Call[];
/** What the vendor holds: blocked addresses by the note their rule carries. */
let rules: Map<string, string>;
let read: 'ok' | 'down';
/** The next write gets no answer; `applied` says whether it took effect. */
let lost: null | { applied: boolean };

const host: ResponderHost = {
  hostState: 'serving',
  get store() {
    return store;
  },
  now: () => clock,
  opts: { lists: ['automations'] },
};

const send = async (url: string, init: RequestInit): Promise<Response> => {
  calls.push({ method: init.method!, url });
  if (init.method === 'GET') {
    if (read === 'down') return new Response('no', { status: 500 });
    return Response.json({ ips: [...rules].map(([notes, id]) => ({ notes, id })) });
  }
  const body = JSON.parse(String(init.body)) as { action: string; id: string | null; value: { notes: string } | null };
  const gone = lost;
  lost = null;
  if (body.action === 'ip.insert' && (!gone || gone.applied)) rules.set(body.value!.notes, `ip_${rules.size + 1}`);
  if (gone) throw new Error('socket closed');
  return Response.json({ id: 'ip_1' });
};

const block = { ...vercelAddressBlock({ name: 'block', keyName: 'vendor', projectId: 'prj_made_up', teamId: 'team_made_up' }) };
const config = (action: unknown = block) => ({
  model: 'a-model',
  actions: [action],
  lookups: [],
  protected: { addresses: [], accounts: [], keys: [] },
  maxCallsPerDay: 10,
  mode: 'act',
});
const run = (over: Partial<ResponderRun> = {}) =>
  createResponder(host, { config: config(), keys: responderKeys(store, AUTO), output: OUTPUT, automationId: AUTO, send, ...over })!;
const ask = (alert: string, over: Partial<ResponderRun> = {}) => run({ alert, ...over }).tools.act('block', '203.0.113.5', 'x');
const writes = () => calls.filter((c) => c.method !== 'GET').length;
const log = () => responderControls(host).records().map((r: ResponderActionRecord) => r.state);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'responder-check-'));
  store = new CloudHostStore(dir, randomBytes(32));
  clock = 1_800_000_000_000;
  calls = [];
  rules = new Map();
  read = 'ok';
  lost = null;
  setResponderKeys(store, AUTO, { vendor: { secret: 'resp-secret-0123456789', id: 'key_resp0001' } });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('before it says something is in force, or sends it again', () => {
  it('asks the vendor, and sends nothing while it still is', async () => {
    const first = await ask('one');
    expect(await ask('two')).toMatchObject({ id: first.id, state: 'done', detail: expect.stringContaining('checked with the vendor') });
    expect(writes()).toBe(1);
  });

  it('sends it again when it was removed by hand, and no longer calls the old one done', async () => {
    const first = await ask('one');
    rules.clear();
    const changed: ResponderActionRecord[] = [];
    const again = await ask('two', { onChange: (r) => changed.push(r) });
    expect(again).toMatchObject({ state: 'done' });
    expect(again.id).not.toBe(first.id);
    expect(writes()).toBe(2);
    expect(changed).toEqual([expect.objectContaining({ id: first.id, state: 'undone', canUndo: false })]);
  });

  it('does not make a second rule for one that timed out and took effect', async () => {
    lost = { applied: true };
    const first = await ask('one');
    expect(first).toMatchObject({ state: 'failed', detail: expect.stringContaining('may still have happened') });
    expect(await ask('two')).toMatchObject({ id: first.id, state: 'done', canUndo: true });
    expect(writes()).toBe(1);
    expect(rules.size).toBe(1);
  });

  it('sends again one that timed out and did not take effect', async () => {
    lost = { applied: false };
    await ask('one');
    expect(await ask('two')).toMatchObject({ state: 'done' });
    expect(writes()).toBe(2);
    expect(log().sort()).toEqual(['done', 'failed']);
  });

  it('says when it could not be checked, and leaves it to the person', async () => {
    await ask('one');
    read = 'down';
    const held = await ask('two');
    expect(held).toMatchObject({ state: 'asking', detail: expect.stringContaining('could not be checked') });
    expect(writes()).toBe(1);
    // The same ask again adds no second card.
    expect(await ask('three')).toMatchObject({ id: held.id });
    expect((await responderControls(host, { send }).approve(held.id)).state).toBe('done');
    expect(writes()).toBe(2);
  });

  it('sends nothing on Approve when the vendor says it is in force after all', async () => {
    await ask('one');
    read = 'down';
    const held = await ask('two');
    read = 'ok';
    const approved = await responderControls(host, { send }).approve(held.id);
    expect(approved).toMatchObject({ state: 'refused', detail: expect.stringContaining('already in force') });
    expect(writes()).toBe(1);
  });

  it('cannot check an action with no read, and says so', async () => {
    const bare = { ...block, undoFind: undefined, undo: null };
    await ask('one', { config: config(bare) });
    expect(await ask('two', { config: config(bare) })).toMatchObject({ state: 'asking', detail: expect.stringContaining('could not be checked') });
    expect(writes()).toBe(1);
  });

  it('sends nothing when the person stops it while the vendor is being asked', async () => {
    await ask('one');
    rules.clear();
    expect(await ask('two', { go: () => false })).toMatchObject({ state: 'refused' });
    expect(writes()).toBe(1);
  });

  it('reads a ban as in force only while its end is to come', async () => {
    let until: string | null = '2099-01-01T00:00:00Z';
    const banSend = async (url: string, init: RequestInit): Promise<Response> => {
      calls.push({ method: init.method!, url });
      return Response.json(init.method === 'GET' ? { banned_until: until } : {});
    };
    const ban = supabaseAccountBan({ keyName: 'vendor', projectRef: 'abcdefghijklmnop', maxPerAlert: 3 });
    const banAsk = (alert: string) =>
      run({ config: config(ban), alert, send: banSend }).tools.act('ban_account', '00000000-0000-4000-8000-000000000001', 'x');
    const first = await banAsk('one');
    expect(await banAsk('two')).toMatchObject({ id: first.id });
    expect(writes()).toBe(1);
    until = null;
    expect((await banAsk('three')).id).not.toBe(first.id);
    expect(writes()).toBe(2);
  });
});

describe('Undo after the responder was turned off', () => {
  it('says why it cannot run', async () => {
    const done = await ask('one');
    setResponderKeys(store, AUTO, {});
    const undone = await responderControls(host, { send }).undo(done.id);
    expect(undone).toMatchObject({ state: 'done', canUndo: true, detail: expect.stringContaining('turned off and its keys were deleted') });
    expect(writes()).toBe(1);
  });
});
