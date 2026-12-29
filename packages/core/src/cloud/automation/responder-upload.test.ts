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
import type { ResponderDraft } from './responder-draft.js';
import { signResponder } from './responder-setup.js';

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
