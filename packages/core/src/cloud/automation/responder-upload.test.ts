import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { setCommandSealKey } from '../../store/command-definition.js';
import { readResponderSecrets, responderRecordsPath, setResponderSecrets } from '../../store/schedule-responder.js';
import { lockCloud } from '../client/client-flows.js';
import type { CloudClient } from '../client/cloud-client.js';
import { sendInParts } from '../client/mirror-client.js';
import { generateSigningKeyPair } from '../keys.js';
import { automationStore } from '../host/host-automation-store.js';
import { createResponder, responderControls } from '../host/host-responder.js';
import { responderFor, responderRows } from '../host/host-responder-setup.js';
import { responderConfig, responderKeys } from '../host/host-responder-store.js';
import { automationMac } from '../testing/automation-mac.js';
import { canary, startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { approveAsOwner } from '../testing/flows.js';
import { diskBytes } from '../testing/mirror-mac.js';
import { commitResponder, prepareResponder } from './mac-responder.js';
import type { ResponderDraft, ResponderToolDraft } from './responder-draft.js';
import { signResponder, type SignedResponder } from './responder-setup.js';

/**
 * F17 (docs/system/cloud-automations-responder-setup.md): the owner Mac's
 * responder approval and upload over a real session. Made-up vendors and canary
 * keys only.
 */

const PROJECT = 'exampleprojectref';
const ADDRESS = '203.0.113.5';
const SECOND = '203.0.113.9';

describe('F17: the responder, from the Mac to the cloud host', { timeout: 60_000 }, () => {
  let stack: CloudStack;
  const closers: (() => void)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) close();
    await stack?.close();
  });

  async function setup() {
    stack = await startCloudStack();
    await stack.startHost({ automations: true });
    await until(() => stack.host.relayMerged, 5000, 'host merged');
    const { mac } = await approveAsOwner(stack);
    const env = automationMac(() => mac);
    closers.push(() => mac.close(), () => env.close());
    env.tap(mac);
    await env.automations.pass();
    await env.approve();
    const secrets = { ANTHROPIC_API_KEY: canary(), SUPABASE_SECRET_KEY: canary(), FIREWALL: canary() };
    const key = (name: keyof typeof secrets) => ({ secret: secrets[name], expires: '2099-01-01' });
    const draft: ResponderDraft = {
      model: 'claude-opus-5-6',
      mode: 'ask',
      maxCallsPerDay: 20,
      tools: [
        { kind: 'supabase-ban', keyName: 'SUPABASE_SECRET_KEY', projectRef: PROJECT, legacyServiceRole: false, maxPerAlert: 1, maxPerDay: 5 },
        {
          kind: 'action',
          name: 'block',
          description: 'Block an address.',
          value: 'address',
          keyName: 'FIREWALL',
          maxPerAlert: 2,
          maxPerDay: 3,
          run: { method: 'POST', url: 'https://api.example.com/blocks', headers: { authorization: 'Bearer {key}' }, body: '{ "ip": "{value}" }' },
          undo: null,
        },
      ],
      protected: { addresses: ['198.51.100.0/24'], accounts: [], keys: [] },
      keys: {
        ANTHROPIC_API_KEY: key('ANTHROPIC_API_KEY'),
        SUPABASE_SECRET_KEY: { ...key('SUPABASE_SECRET_KEY'), vendorId: 'key_0001abc' },
        FIREWALL: key('FIREWALL'),
      },
    };
    return { mac, env, draft, secrets };
  }

  type Env = Awaited<ReturnType<typeof setup>>['env'];
  async function approve(env: Env, draft: ResponderDraft) {
    env.automations.approveResponder(env.automations.prepareResponder(env.id, draft));
    await env.automations.pass();
  }

  const puts = (env: Env) => env.commands().filter((c) => c.cmd === 'responder-put');
  const replay = (mac: CloudClient, command: unknown) =>
    sendInParts(mac, { type: 'automation-part', ok: 'automation-ok' }, [JSON.stringify(command)]);
  const protecting = (draft: ResponderDraft): ResponderDraft => ({
    ...draft,
    protected: { ...draft.protected, addresses: [...draft.protected.addresses, '203.0.113.0/24'] },
  });

  const header = { authorization: 'Bearer {key}' };
  const revoke: ResponderToolDraft = {
    kind: 'action',
    name: 'revoke',
    description: 'Retire one key.',
    value: 'key',
    keyName: 'FIREWALL',
    maxPerAlert: 3,
    maxPerDay: 3,
    run: { method: 'POST', url: 'https://api.example.com/retired', headers: header, body: '{"id":"{value}"}' },
    undo: null,
  };
  const whoami: ResponderToolDraft = {
    kind: 'lookup',
    name: 'seen_from',
    description: 'What was seen from one address.',
    value: 'address',
    keyName: 'FIREWALL',
    maxPerAlert: 3,
    run: { method: 'GET', url: 'https://api.example.com/seen?ip={value}', headers: header, body: '' },
  };
  const acting = (draft: ResponderDraft): ResponderDraft => ({ ...draft, mode: 'act', tools: [...draft.tools, revoke, whoami] });
  /** A vendor that counts what reaches it. */
  function vendor() {
    const urls: string[] = [];
    const send = async (url: string) => {
      urls.push(url);
      return Response.json({ ok: true });
    };
    return { urls, send };
  }

  it('names the automation in what it asks, and shows which item Undo would act on', async () => {
    const { env, draft } = await setup();
    const tools: ResponderToolDraft[] = [
      {
        ...(revoke as Extract<ResponderToolDraft, { kind: 'action' }>),
        undo: { method: 'DELETE', url: 'https://api.example.com/retired/{result.ref}', headers: header, body: '' },
        undoFind: {
          request: { method: 'GET', url: 'https://api.example.com/retired', headers: header, body: null },
          list: 'data.rows',
          where: { subject: '{value}', origin: 'stand-in' },
        },
      },
    ];
    const prepared = env.automations.prepareResponder(env.id, { ...draft, tools, keys: { ...draft.keys } });
    expect(prepared.question).toBe('Let an AI in your cloud read the alerts of “Stand-in check” and ask you to act?');
    expect(prepared.detail).toContain('Automation: “Stand-in check”');
    expect(prepared.detail).toContain('Before undo, and before sending it again: GET https://api.example.com/retired');
    expect(prepared.detail).toContain('one item of "data.rows" in that answer where "subject" is "{value}" and "origin" is "stand-in"');
    expect(env.automations.prepareResponder(env.id, { ...draft, mode: 'act' }).question).toContain('act on the alerts of “Stand-in check” by itself');
  });

  it('keeps no key that was typed as a vendor id or given to a tool as well', async () => {
    const { mac, env, draft, secrets } = await setup();
    const typed = (name: string, over: object): ResponderDraft => ({ ...draft, keys: { ...draft.keys, [name]: { ...draft.keys[name]!, ...over } } });
    for (const vendorId of [secrets.FIREWALL, `id-${secrets.SUPABASE_SECRET_KEY}`]) {
      expect(() => env.automations.prepareResponder(env.id, typed('FIREWALL', { vendorId }))).toThrow(/vendor id of FIREWALL holds a key/);
    }
    expect(() => env.automations.prepareResponder(env.id, typed('FIREWALL', { secret: secrets.ANTHROPIC_API_KEY }))).toThrow(/holds the model key/);

    // The host checks the same, whatever the Mac that signed it did.
    await approve(env, draft);
    const put = puts(env)[0] as { approval: SignedResponder; keys: Record<string, string> };
    const resigned = (change: (setup: SignedResponder['setup']) => void) => {
      const next = structuredClone(put.approval.setup);
      change(next);
      return signResponder(mac.device, { setup: next, host: put.approval.host, at: put.approval.at + 1 });
    };
    const leaky = resigned((s) => (s.keys.find((k) => k.name === 'FIREWALL')!.id = secrets.FIREWALL));
    await expect(replay(mac, { ...put, approval: leaky })).rejects.toThrow(/holds a key/);
    const doubled = { ...put, approval: resigned(() => {}), keys: { ...put.keys, FIREWALL: secrets.ANTHROPIC_API_KEY } };
    await expect(replay(mac, doubled)).rejects.toThrow(/holds the model key/);
    expect(responderKeys(stack.host.store, env.id).FIREWALL).toEqual({ secret: secrets.FIREWALL });
  });

  it('leaves alone a responder another copy of Sideboard on this Mac approved', async () => {
    const { env, draft } = await setup();
    await approve(env, draft);
    const mine = process.env.SIDEBOARD_APP_DATA;
    process.env.SIDEBOARD_APP_DATA = `${mine}-another`;
    env.sent.length = 0;
    await env.automations.pass();
    process.env.SIDEBOARD_APP_DATA = mine;
    expect(env.commands()).toEqual([]);
    expect(responderRows(stack.host)).toHaveLength(1);
  });

  it('takes a new or changed vendor id only with the key typed beside it', async () => {
    const { env, draft, secrets } = await setup();
    await approve(env, draft);
    // The values left blank keep the saved keys, as the form sends them.
    const saved = (name: string, vendorId?: string): ResponderDraft => {
      const keys = Object.fromEntries(Object.entries(draft.keys).map(([n, k]) => [n, { expires: k.expires, ...(k.vendorId ? { vendorId: k.vendorId } : {}) }]));
      return { ...draft, keys: { ...keys, [name]: { expires: keys[name]!.expires, ...(vendorId ? { vendorId } : {}) } } };
    };
    const pasted = canary();
    for (const name of ['FIREWALL', 'SUPABASE_SECRET_KEY']) {
      expect(() => env.automations.prepareResponder(env.id, saved(name, pasted))).toThrow(new RegExp(`of ${name}, type its value again`));
    }
    // The approved id kept, or one removed, needs nothing typed.
    expect(env.automations.prepareResponder(env.id, saved('SUPABASE_SECRET_KEY', 'key_0001abc')).setup.keys).toContainEqual({ name: 'SUPABASE_SECRET_KEY', id: 'key_0001abc' });
    expect(env.automations.prepareResponder(env.id, saved('SUPABASE_SECRET_KEY')).setup.keys).toContainEqual({ name: 'SUPABASE_SECRET_KEY', id: null });
    const typed = saved('FIREWALL', 'fwk_40017');
    typed.keys.FIREWALL = { ...typed.keys.FIREWALL!, secret: secrets.FIREWALL };
    expect(env.automations.prepareResponder(env.id, typed).setup.keys).toContainEqual({ name: 'FIREWALL', id: 'fwk_40017' });
  });

  it('stops a run already going when it is turned off, and does not let it put its config back', async () => {
    const { env, draft } = await setup();
    await approve(env, acting(draft));
    const { urls, send } = vendor();
    const run = { ...responderFor(stack.host, env.id)!, automationId: env.id, output: 'probes from 192.0.2.41, 192.0.2.42 and 192.0.2.43', send };
    const running = createResponder(stack.host, run)!;
    expect((await running.tools.act('block', '192.0.2.41', 'probing')).state).toBe('done');
    expect(urls).toHaveLength(1);

    env.automations.stopResponder(env.id);
    await env.automations.pass();
    const stopped = { state: 'refused', detail: 'the responder was turned off' };
    expect(await running.tools.act('block', '192.0.2.42', 'probing')).toMatchObject(stopped);
    expect(await running.tools.lookup('seen_from', '192.0.2.42')).toEqual({ ok: false, text: 'refused: the responder was turned off' });
    // Started just after, with the config it read just before.
    const late = createResponder(stack.host, run)!;
    expect(responderConfig(stack.host.store, env.id)).toBeNull();
    expect((await late.tools.act('block', '192.0.2.43', 'probing')).state).toBe('refused');
    expect((await late.tools.lookup('seen_from', '192.0.2.43')).ok).toBe(false);

    // Turned on again: the run from before the turn-off stays stopped.
    await approve(env, acting(draft));
    expect(await running.tools.act('block', '192.0.2.43', 'probing')).toMatchObject(stopped);
    expect(urls).toHaveLength(1);
  });

  it.each(['the host heard of the turn-off', 'the turn-off never reached the host'])('does not bring old asks back when turned on again: %s', async (which) => {
    const { env, draft } = await setup();
    await approve(env, draft);
    const { urls, send } = vendor();
    const running = createResponder(stack.host, { ...responderFor(stack.host, env.id)!, automationId: env.id, output: 'probes from 192.0.2.51', send })!;
    const asked = await running.tools.act('block', '192.0.2.51', 'probing');
    expect(asked.state).toBe('asking');

    if (which === 'the turn-off never reached the host') env.fault.drop = (text) => text.includes('"responder-off"');
    env.automations.stopResponder(env.id);
    await env.automations.pass();
    env.fault.drop = undefined;
    await approve(env, draft);

    expect(responderRows(stack.host)).toMatchObject([{ id: env.id, ready: true }]);
    expect(await responderControls(stack.host, { send }).approve(asked.id)).toMatchObject({ state: 'refused', detail: 'the responder was turned off' });
    expect(urls).toEqual([]);
  });

  it('sends an approval made while the turn-off was on its way', async () => {
    const { env, draft } = await setup();
    await approve(env, draft);
    let again = true;
    env.fault.drop = (text) => {
      if (again && text.includes('"responder-off"')) {
        again = false;
        env.automations.approveResponder(env.automations.prepareResponder(env.id, draft));
      }
      return false;
    };
    env.automations.stopResponder(env.id);
    await env.automations.pass();
    await env.automations.pass();
    expect(responderFor(stack.host, env.id)).not.toBeNull();
    expect(env.automations.responderView(env.id)).toMatchObject({ state: 'ready' });
  });

  it('applies a vendor id added while a run is going', async () => {
    const { env, draft } = await setup();
    await approve(env, acting(draft));
    const { urls, send } = vendor();
    const output = 'unfamiliar use of fwk_88120 and fwk_88121';
    const running = createResponder(stack.host, { ...responderFor(stack.host, env.id)!, automationId: env.id, output, send })!;

    const named = acting(draft);
    await approve(env, { ...named, keys: { ...named.keys, FIREWALL: { ...named.keys.FIREWALL!, vendorId: 'fwk_88120' } } });
    expect(await running.tools.act('revoke', 'fwk_88120', 'unfamiliar')).toMatchObject({ state: 'refused', detail: 'a protected key' });
    expect(urls).toEqual([]);
    expect((await running.tools.act('revoke', 'fwk_88121', 'unfamiliar')).state).toBe('done');
  });

  it('sends what was approved, and keeps the keys out of everything a run is built from', async () => {
    const { env, draft, secrets } = await setup();
    const prepared = env.automations.prepareResponder(env.id, draft);
    expect(prepared.detail).toContain('Mode: ask');
    expect(prepared.detail).toContain('https://api.example.com/blocks');
    expect(prepared.detail).toContain('{"ip":"{value}"}');
    expect(prepared.detail).toContain('198.51.100.0/24');
    expect(prepared.detail).toContain('vendor id key_0001abc');
    for (const secret of Object.values(secrets)) expect(prepared.detail).not.toContain(secret);
    env.automations.approveResponder(prepared);
    await env.automations.pass();

    const held = responderFor(stack.host, env.id)!;
    expect(held.apiKey).toBe(secrets.ANTHROPIC_API_KEY);
    expect(held.keys).toEqual({
      FIREWALL: { secret: secrets.FIREWALL },
      SUPABASE_SECRET_KEY: { secret: secrets.SUPABASE_SECRET_KEY, id: 'key_0001abc' },
    });
    expect(held.config.mode).toBe('ask');
    expect(env.automations.responderView(env.id)).toMatchObject({ state: 'ready', status: 'On. Every action waits for your Approve.' });
    expect(env.automations.responderView(env.id)!.draft.tools.map((t) => t.kind)).toEqual(['supabase-ban', 'action']);
    expect(JSON.stringify(env.automations.responderView(env.id))).not.toContain(secrets.FIREWALL);

    // Nothing the sandbox is built from has any of them.
    const store = automationStore(stack.host);
    const sandbox = JSON.stringify([store.bundle(env.id), stack.host.store.vault()]);
    for (const [name, secret] of Object.entries(secrets)) {
      expect(sandbox).not.toContain(secret);
      expect(store.keyValue(env.id, name)).toBeNull();
      expect(diskBytes(stack.dataDir).toString('latin1')).not.toContain(secret);
      expect(stack.relayLog.join('\n')).not.toContain(secret);
    }
    // Sent once: a later pass has nothing to say.
    await env.automations.pass();
    expect(puts(env)).toHaveLength(1);
  });

  it('applies a newly protected entry to an action already waiting', async () => {
    const { env, draft } = await setup();
    await approve(env, draft);
    const held = responderFor(stack.host, env.id)!;
    const run = { ...held, automationId: env.id, output: `failed sign-ins from ${ADDRESS} and ${SECOND}` };
    const running = createResponder(stack.host, run)!;
    const asked = await running.tools.act('block', ADDRESS, 'many failures');
    expect(asked.state).toBe('asking');

    await approve(env, protecting(draft));
    expect(responderConfig(stack.host.store, env.id)!.protected.addresses).toContain('203.0.113.0/24');
    expect(await responderControls(stack.host).approve(asked.id)).toMatchObject({ state: 'refused', detail: 'a protected address' });
    // A run that started before the change cannot act on it either, or put the old config back.
    expect(await running.tools.act('block', SECOND, 'again')).toMatchObject({ state: 'refused', detail: 'a protected address' });
    createResponder(stack.host, run);
    expect(responderConfig(stack.host.store, env.id)!.protected.addresses).toContain('203.0.113.0/24');
  });

  it('takes no approval older than the last one, or after it is turned off', async () => {
    const { mac, env, draft } = await setup();
    await approve(env, draft);
    const first = puts(env)[0]!;
    await approve(env, protecting(draft));
    await expect(replay(mac, first)).rejects.toThrow(/newer approval/);
    expect(responderFor(stack.host, env.id)!.config.protected.addresses).toContain('203.0.113.0/24');

    const second = puts(env)[1]!;
    env.automations.stopResponder(env.id);
    expect(readResponderSecrets(env.id)).toEqual({});
    await env.automations.pass();
    expect(responderRows(stack.host)).toEqual([]);
    expect(responderKeys(stack.host.store, env.id)).toEqual({});
    expect(responderConfig(stack.host.store, env.id)).toBeNull();
    expect(responderFor(stack.host, env.id)).toBeNull();
    await expect(replay(mac, second)).rejects.toThrow(/newer approval/);
    expect(env.automations.responderView(env.id)).toMatchObject({ state: 'off', savedKeys: [] });
  });

  it('takes approvals again after this Mac’s clock ran a day ahead and was put back', async () => {
    const { env, draft } = await setup();
    env.clock.skew += 86_400_000;
    await approve(env, draft);
    env.clock.skew -= 86_400_000;
    await approve(env, protecting(draft));
    expect(responderFor(stack.host, env.id)!.config.protected.addresses).toContain('203.0.113.0/24');
    // Off, and on again, on the clock that is now behind what the host has seen.
    env.automations.stopResponder(env.id);
    await env.automations.pass();
    expect(responderFor(stack.host, env.id)).toBeNull();
    // As after the app starts again: nothing this copy saw is left, so only the host's list says how new it was.
    env.automations.hostGone();
    await env.automations.pass();
    await approve(env, draft);
    expect(responderFor(stack.host, env.id)).not.toBeNull();
  });

  it('takes nothing this Mac’s person did not sign', async () => {
    const { mac, env, draft } = await setup();
    await approve(env, draft);
    const put = puts(env)[0] as { approval: { setup: { config: { mode: string } }; host: string; at: number }; keys: Record<string, string> };

    const widened = structuredClone(put);
    widened.approval.setup.config.mode = 'act';
    widened.approval.at += 1000;
    await expect(replay(mac, widened)).rejects.toThrow(/not signed by the owner Mac/);
    const other = signResponder(generateSigningKeyPair(), { setup: widened.approval.setup as never, host: put.approval.host, at: widened.approval.at });
    await expect(replay(mac, { ...put, approval: other })).rejects.toThrow(/not signed by the owner Mac/);

    // A file edit on the Mac widens nothing: the record no longer matches its signature.
    const path = responderRecordsPath();
    writeFileSync(path, readFileSync(path, 'utf8').replace('"mode": "ask"', '"mode": "act"'));
    env.sent.length = 0;
    await env.automations.pass();
    expect(puts(env)).toHaveLength(0);
    expect(env.automations.responderView(env.id)).toMatchObject({ state: 'not-ready' });
    expect(responderFor(stack.host, env.id)!.config.mode).toBe('ask');
  });

  it('neither sends nor keeps a key swapped in the file', async () => {
    const { env, draft } = await setup();
    await approve(env, draft);
    const swapped = canary();
    setResponderSecrets(env.id, { ...readResponderSecrets(env.id), ANTHROPIC_API_KEY: swapped });
    env.sent.length = 0;
    await env.automations.pass();
    expect(puts(env)).toHaveLength(0);
    expect(env.automations.responderView(env.id)).toMatchObject({ state: 'not-ready', savedKeys: [] });
    expect(responderFor(stack.host, env.id)!.apiKey).not.toBe(swapped);
    // Approving again cannot carry it in unseen: the values have to be typed.
    const blank = Object.fromEntries(Object.entries(draft.keys).map(([name, k]) => [name, { expires: k.expires }]));
    expect(() => env.automations.prepareResponder(env.id, { ...draft, keys: blank })).toThrow(/Add a value/);
  });

  it('is approved only with the app’s key', async () => {
    const { mac, env, draft } = await setup();
    const prepared = env.automations.prepareResponder(env.id, draft);
    setCommandSealKey(null);
    expect(() => prepareResponder(env.id, draft)).toThrow(/only in Sideboard\.app/);
    expect(() => commitResponder(prepared, { device: mac.device, host: mac.hostKey! })).toThrow(/only in Sideboard\.app/);
  });

  it('goes when cloud runs stop, and with Lock', async () => {
    const { mac, env, draft } = await setup();
    await approve(env, draft);
    env.automations.stopRuns(env.id);
    await env.automations.pass();
    expect(responderRows(stack.host)).toEqual([]);
    expect(responderKeys(stack.host.store, env.id)).toEqual({});

    await env.approve();
    await approve(env, { ...draft });
    expect(responderRows(stack.host)).toMatchObject([{ id: env.id, ready: true }]);
    await lockCloud(mac);
    expect(responderFor(stack.host, env.id)).toBeNull();
    expect(diskBytes(stack.dataDir).toString('latin1')).not.toContain('api.example.com');
  });
});
