import { afterEach, describe, expect, it } from 'vitest';
import { PhoneAskFeed } from '../../../../apps/mobile/phone-cloud-asks.ts';
import { resumeSession } from './client/client-flows.js';
import { until } from './testing/cloud-stack.js';
import { beginAuth, call, connectorEnv, follow, mcpClient, REDIRECT, signIn, token, type ConnectorEnv } from './testing/connector-env.js';

/**
 * S3b on the phone (docs/system/self-hosted-cloud.md §17.4): the phone app's
 * own feed (apps/mobile/phone-cloud-asks.ts), against a real relay and cloud
 * host, picks up an assistant's consent and its merge request, and answers
 * them with the phone's key. The native rows and the keychain need a device
 * or the simulator.
 */

let env: ConnectorEnv | null = null;
let feed: PhoneAskFeed | null = null;
afterEach(async () => {
  feed?.stop();
  feed = null;
  await env?.close();
  env = null;
});

describe('S3b: the phone app’s feed answers assistants', () => {
  it('(s3b check 1, partial: the phone app’s feed against a real relay and host; the native rows need the simulator) consent on the phone: three codes, a wrong pick signs nothing, the right one signs in the assistant', async () => {
    env = await connectorEnv();
    env.mac.close();
    const phone = env.phone;
    feed = new PhoneAskFeed(async () => (await resumeSession(phone), phone), 50, { firstMs: 50, maxMs: 200 });
    await feed.start();
    const a = await beginAuth(env, { name: 'Claude' });
    await until(() => feed!.assistants().consents.length === 1, 5000, 'consent on the phone feed');
    const ask = feed.assistants().consents[0]!;
    expect(ask.codes).toHaveLength(3);
    expect(ask.codes).toContain(a.code);
    const wrong = ask.codes.find((c) => c !== a.code)!;
    expect(await feed.answerConsent(ask.askId, 'allow', wrong)).toMatchObject({ ok: false });
    expect(await feed.answerConsent(ask.askId, 'allow', a.code)).toMatchObject({ ok: true });
    await until(() => feed!.assistants().consents.length === 0, 5000, 'consent resolved');
    const back = await follow(env, a);
    expect((await token(env, { grant_type: 'authorization_code', client_id: a.clientId, code: back!.searchParams.get('code')!, code_verifier: a.verifier, redirect_uri: REDIRECT })).status).toBe(200);
  }, 30_000);

  it('(s3b check 6, partial: the phone app’s feed; the native rows need the simulator) an assistant’s merge request reaches the phone feed and only its signature approves it', async () => {
    env = await connectorEnv();
    const s = await signIn(env);
    const phone = env.phone;
    feed = new PhoneAskFeed(async () => (await resumeSession(phone), phone), 50, { firstMs: 50, maxMs: 200 });
    await feed.start();
    const c = await mcpClient(env, s.access);
    const projects = (await call(c, 'read_board')).structuredContent!.projects as { id: string }[];
    const ws = ((await call(c, 'create_workspace', { project: projects[0]!.id, repo: 'acme/app', title: 'T' })).structuredContent as { id: string }).id;
    const merge = (await call(c, 'ask_git', { workspaceId: ws, action: 'merge', pr: 7, base: 'main', headSha: 'e'.repeat(40) })).structuredContent as { askId: string };
    await until(() => feed!.assistants().writes.some((w) => w.askId === merge.askId), 5000, 'merge on the phone feed');
    expect(feed.assistants().writes[0]).toMatchObject({ kind: 'merge', workspace: ws, title: 'Merge PR #7?' });
    expect(await feed.answerWrite(merge.askId, 'allow')).toMatchObject({ ok: true });
    expect(env.stack.host.store.audit().filter((x) => x.event === 'merge-approved')[0]!.data).toMatchObject({ by: phone.device.publicKey });
    await c.close();
  }, 30_000);
});
