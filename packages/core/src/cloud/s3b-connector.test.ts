import { afterEach, describe, expect, it } from 'vitest';
import { resumeSession } from './client/client-flows.js';
import { answerConsent, consentVerificationText, openConsentAsks, revokeConnector, setAssistants } from './client/assistants.js';
import { REVOKE_STATE_TEXT } from './client/client-state.js';
import { until } from './testing/cloud-stack.js';
import { addPhone } from './testing/flows.js';
import { askOf, present, signAnswer } from './testing/mcp-env.js';
import { beginAuth, call, connectorEnv, consentOn, follow, mcpClient, rawMcp, REDIRECT, signIn, token, type ConnectorEnv } from './testing/connector-env.js';

/**
 * S3b (docs/system/self-hosted-cloud.md §16 S3b, §17): the cloud host's
 * assistant connector, trusted half, driven through the child's HTTP layer
 * (`connector/front.ts`) in-process. The edge, TLS and the child process are
 * S3b-c's e2e. Checks are tagged `(s3b check N)`; a partial one says what is
 * left for which run.
 */

let env: ConnectorEnv | null = null;
afterEach(async () => {
  await env?.close();
  env = null;
});

const audits = (e: ConnectorEnv, event: string) => e.stack.host.store.audit().filter((a) => a.event === event);
const hold = (prompt: string) => (prompt.includes('hold') ? 120_000 : 0);
const harness = (p: string) => [process.execPath, '-e', `setTimeout(() => {}, ${hold(p)})`];

describe('S3b: steering cloud workspaces from an assistant with the Mac off', () => {
  it('(s3b check 1, partial: in-process front; the edge, TLS and the MCP Inspector run in S3b-c’s e2e) consent on the phone only, then create, send, wait (status only), read the board and send a follow-up, all audited with attribution', async () => {
    env = await connectorEnv();
    // The Mac is off: its session closes and it answers nothing.
    env.mac.close();
    const a = await beginAuth(env, { name: 'Claude' });
    expect(a.page.status).toBe(200);
    const ask = await consentOn(env.phone, a.authRequestId);
    // The card shows these separately: three codes (one is the browser's), the redirect host, how the app was identified, its own name.
    expect(ask.codes).toHaveLength(3);
    expect(ask.codes).toContain(a.code);
    expect(ask.redirectHost).toBe('127.0.0.1:6274');
    expect(consentVerificationText(ask)).toBe('Self-registered (name not verified)');
    expect(ask.clientName).toBe('Claude');
    expect(ask.projectNames.sort()).toEqual(['alpha', 'beta']);
    const ok = await answerConsent(env.phone, ask.askId, 'allow', a.code);
    expect(ok).toMatchObject({ ok: true });
    const back = await follow(env, a);
    const t = await token(env, { grant_type: 'authorization_code', client_id: a.clientId, code: back!.searchParams.get('code')!, code_verifier: a.verifier, redirect_uri: REDIRECT });
    expect(t.status).toBe(200);
    const grant = env.stack.host.connector.auth.listGrants()[0]!;
    expect(grant.approvedBy).toBe(env.phone.device.publicKey);

    const c = await mcpClient(env, t.body.access_token!);
    const board = await call(c, 'read_board');
    const projects = board.structuredContent!.projects as { id: string; name: string }[];
    const alpha = projects.find((p) => p.name === 'alpha')!.id;
    const made = await call(c, 'create_workspace', { project: alpha, repo: 'acme/app', title: 'Fix the login bug' });
    const ws = (made.structuredContent as { id: string }).id;
    expect(made.structuredContent).toMatchObject({ status: 'starting' });
    const sent = await call(c, 'send_to_chat', { workspaceId: ws, text: 'Find the login bug.' });
    expect(sent.structuredContent).toMatchObject({ outcome: 'applied' });
    const waited = await call(c, 'wait_for_turn', { workspaceId: ws, timeoutSeconds: 20 });
    // Status only: exactly these keys.
    expect(Object.keys(waited.structuredContent!).sort()).toEqual(['chatId', 'endedAt', 'failureClass', 'needsYou', 'outcome', 'stillRunning', 'turnId']);
    expect(waited.structuredContent).toMatchObject({ stillRunning: false, outcome: 'completed' });
    const listed = await call(c, 'read_board');
    // The title is bounded metadata from the person or the assistant (the create, or a chat's first message), never a reply.
    expect((listed.structuredContent!.workspaces as { id: string; title: string }[]).find((w) => w.id === ws)?.title.length).toBeLessThanOrEqual(120);
    const followUp = await call(c, 'send_to_chat', { workspaceId: ws, text: 'Now add a test.' });
    expect(followUp.structuredContent).toMatchObject({ outcome: 'applied' });
    await call(c, 'wait_for_turn', { workspaceId: ws, timeoutSeconds: 20 });

    // Attribution: every call names the grant; the chat it started is owned by the grant.
    const principal = `connector:${grant.id}`;
    const calls = audits(env, 'connector-call');
    expect(calls.map((x) => x.data.tool)).toEqual(['read_board', 'create_workspace', 'send_to_chat', 'wait_for_turn', 'read_board', 'send_to_chat', 'wait_for_turn']);
    expect(calls.every((x) => x.data.principal === principal)).toBe(true);
    expect(audits(env, 'connector-created')[0]!.data).toMatchObject({ grant: grant.id, workspace: ws });
    await until(() => env!.stack.host.workspace?.rows().find((r) => r.workspaceId === ws)?.chats.main?.owner === principal, 5000, 'owner');
    expect(audits(env, 'connector-granted')[0]!.data).toMatchObject({ grant: grant.id, by: env.phone.device.publicKey });
    // The consent was answered only by the phone.
    expect(audits(env, 'card-answered').filter((x) => x.data.askId === a.authRequestId).map((x) => x.data.client)).toEqual([env.phone.device.publicKey]);
    await c.close();
  }, 60_000);
});

describe('S3b: consent outcomes (check 2)', () => {
  it('(s3b check 2) deny from the phone: no code is issued', async () => {
    env = await connectorEnv();
    env.mac.close();
    const a = await beginAuth(env);
    const ask = await consentOn(env.phone, a.authRequestId);
    expect(await answerConsent(env.phone, ask.askId, 'deny', null)).toMatchObject({ ok: true });
    const back = await follow(env, a);
    expect(back?.searchParams.get('error')).toBe('access_denied');
    expect(back?.searchParams.get('code')).toBeNull();
    expect(env.stack.host.connector.auth.listGrants()).toEqual([]);
    expect(audits(env, 'connector-denied')).toHaveLength(1);
  }, 30_000);

  it('(s3b check 2) a wrong code picked on the phone signs nothing', async () => {
    env = await connectorEnv();
    const a = await beginAuth(env);
    const ask = await consentOn(env.phone, a.authRequestId);
    const wrong = ask.codes.find((c) => c !== a.code)!;
    expect(await answerConsent(env.phone, ask.askId, 'allow', wrong)).toMatchObject({ ok: false });
    expect(env.phone.state.ops.filter((o) => o.op.kind === 'approval')).toHaveLength(0);
    expect(openConsentAsks(env.phone).map((x) => x.askId)).toContain(a.authRequestId);
  }, 30_000);

  it('(s3b check 2) an expired card is refused, and a later approval fails', async () => {
    const clock = { skew: 0 };
    env = await connectorEnv({ clock });
    const a = await beginAuth(env);
    const ask = await consentOn(env.phone, a.authRequestId);
    const card = env.phone.state.cards.find((x) => x.askId === ask.askId)!;
    const signedNow = signAnswer(env.stack, env.phone.device.secretKey, askOf(card));
    // The host's clock moves 11 minutes: the request and its card expire.
    clock.skew = 11 * 60_000;
    env.stack.host.connector.sweepNow();
    await env.phone.catchUp();
    expect(openConsentAsks(env.phone)).toEqual([]);
    expect(env.stack.host.journal.openAsks().some((x) => x.body.askId === a.authRequestId)).toBe(false);
    const late = await present(env.phone, signedNow);
    expect(late).toMatchObject({ type: 'op-result', state: 'refused' });
    expect(await answerConsent(env.phone, ask.askId, 'allow', a.code)).toMatchObject({ ok: false });
    expect(await follow(env, a, 1)).toBeNull();
    expect(env.stack.host.connector.auth.listGrants()).toEqual([]);
  }, 30_000);

  it('(s3b check 2) competing answers from two phones: one commits, the other gets "Already answered"', async () => {
    env = await connectorEnv();
    const second = await addPhone(env.stack, env.mac, 'Phone 2');
    env.mac.close();
    const a = await beginAuth(env);
    await consentOn(env.phone, a.authRequestId);
    await consentOn(second, a.authRequestId);
    const [one, two] = await Promise.all([answerConsent(env.phone, a.authRequestId, 'allow', a.code), answerConsent(second, a.authRequestId, 'allow', a.code)]);
    expect([one.ok, two.ok].sort()).toEqual([false, true]);
    expect([one, two].find((x) => !x.ok)!.message).toMatch(/already answered/i);
    expect(env.stack.host.connector.auth.listGrants()).toHaveLength(1);
  }, 30_000);

  it('(s3b check 2) an approval whose signed redirectUri, codeChallenge, scopes or projects differ from the pending request is refused', async () => {
    env = await connectorEnv();
    const a = await beginAuth(env);
    await consentOn(env.phone, a.authRequestId);
    const card = env.phone.state.cards.find((x) => x.askId === a.authRequestId)!;
    const base = askOf(card) as Extract<ReturnType<typeof askOf>, { kind: 'connector-consent' }>;
    const variants = [
      { ...base, redirectUri: 'https://claude.ai/api/mcp/auth_callback' },
      { ...base, codeChallenge: 'A'.repeat(43) },
      { ...base, scopes: ['cloud:read'] },
      { ...base, projects: [base.projects[0]!] },
    ];
    for (const v of variants) {
      const r = await present(env.phone, signAnswer(env.stack, env.phone.device.secretKey, v));
      expect(r).toMatchObject({ state: 'refused' });
    }
    expect(audits(env, 'approval-refused').filter((x) => x.data.askId === a.authRequestId)).toHaveLength(4);
    expect(env.stack.host.connector.auth.listGrants()).toEqual([]);
    // The exact request still works.
    expect(await answerConsent(env.phone, a.authRequestId, 'allow', a.code)).toMatchObject({ ok: true });
  }, 30_000);

  it('(s3b check 2) the Mac returning after the phone approved sees its card resolved', async () => {
    env = await connectorEnv();
    const a = await beginAuth(env);
    // The Mac saw the card open, then went off.
    await consentOn(env.mac, a.authRequestId);
    env.mac.close();
    await consentOn(env.phone, a.authRequestId);
    expect(await answerConsent(env.phone, a.authRequestId, 'allow', a.code)).toMatchObject({ ok: true });
    await resumeSession(env.mac);
    await env.mac.catchUp();
    const onMac = env.mac.state.cards.find((x) => x.askId === a.authRequestId);
    expect(onMac?.resolvedBy).toBe(env.phone.device.publicKey);
    expect(openConsentAsks(env.mac)).toEqual([]);
  }, 30_000);

  it('(s3b check 4) cloud:transcripts is refused at consent before S4, and raises no card', async () => {
    env = await connectorEnv();
    const a = await beginAuth(env, { scope: 'cloud:read cloud:transcripts' });
    expect(a.page.status).toBe(400);
    expect(await a.page.text()).toMatch(/transcripts is not available/);
    await env.phone.catchUp();
    expect(openConsentAsks(env.phone)).toEqual([]);
  }, 30_000);

  it('(s3b check 4) the metadata advertises only cloud:read and cloud:write', async () => {
    env = await connectorEnv();
    const as = (await (await fetch(`${env.origin}/.well-known/oauth-authorization-server`)).json()) as { scopes_supported: string[] };
    const prm = (await (await fetch(`${env.origin}/.well-known/oauth-protected-resource/mcp`)).json()) as { scopes_supported: string[]; resource: string };
    expect(as.scopes_supported).toEqual(['cloud:read', 'cloud:write']);
    expect(prm).toMatchObject({ scopes_supported: ['cloud:read', 'cloud:write'], resource: env.mcpUrl });
  }, 30_000);
});

describe('S3b: when revocation takes effect (check 3)', () => {
  it('(s3b check 3) a revoke from the phone during wait_for_turn: the stream gets 401 within 5 s, and the phone shows "Revoked on your cloud host" from the host’s signed acknowledgement', async () => {
    env = await connectorEnv({ harness });
    env.mac.close();
    const s = await signIn(env);
    const c = await mcpClient(env, s.access);
    const projects = (await call(c, 'read_board')).structuredContent!.projects as { id: string; name: string }[];
    const ws = ((await call(c, 'create_workspace', { project: projects[0]!.id, repo: 'acme/app', title: 'Long' })).structuredContent as { id: string }).id;
    await call(c, 'send_to_chat', { workspaceId: ws, text: 'hold on' });
    const started = Date.now();
    const waiting = rawMcp(env, s.access, { id: 9, method: 'tools/call', params: { name: 'wait_for_turn', arguments: { workspaceId: ws, timeoutSeconds: 45 } } });
    await new Promise((r) => setTimeout(r, 300));
    const revokedAt = Date.now();
    const revoked = await revokeConnector(env.phone, s.grantId);
    const res = await waiting;
    expect(res.status).toBe(401);
    expect(Date.now() - revokedAt).toBeLessThan(5000);
    expect(Date.now() - started).toBeLessThan(45_000);
    expect(revoked.state).toBe('revoked-on-host');
    expect(REVOKE_STATE_TEXT[revoked.state]).toBe('Revoked on your cloud host');
    // The mark was on disk before the acknowledgement.
    expect(env.stack.host.connector.auth.grant(s.grantId)?.revokedAt).toBeTypeOf('number');
    expect((await rawMcp(env, s.access, { id: 10, method: 'tools/list' })).status).toBe(401);
  }, 60_000);

  it('(s3b check 3) without the host’s acknowledgement the phone does not say "Revoked on your cloud host"', async () => {
    env = await connectorEnv();
    const s = await signIn(env);
    env.stack.host.freeze();
    const revoked = await revokeConnector(env.phone, s.grantId, { hostTimeoutMs: 500 });
    expect(revoked.state).not.toBe('revoked-on-host');
    env.stack.host.thaw();
    await until(() => env!.stack.host.state.revokedConnectors.includes(s.grantId), 5000, 'merged');
    expect((await rawMcp(env, s.access, { id: 1, method: 'tools/list' })).status).toBe(401);
  }, 30_000);

  it('(s3b check 3) a refresh racing the revoke issues no usable token; a code issued before the revoke cannot be exchanged after it', async () => {
    env = await connectorEnv();
    const s = await signIn(env);
    // A refresh that committed just before the revoke: its tokens are refused at first use.
    const before = await token(env, { grant_type: 'refresh_token', client_id: s.clientId, refresh_token: s.refresh });
    expect(before.status).toBe(200);
    // A second sign-in's code, issued and not yet exchanged.
    const a = await beginAuth(env);
    await consentOn(env.phone, a.authRequestId);
    await answerConsent(env.phone, a.authRequestId, 'allow', a.code);
    const code = (await follow(env, a))!.searchParams.get('code')!;
    const second = env.stack.host.connector.auth.listGrants().find((g) => g.id !== s.grantId)!;
    await revokeConnector(env.phone, s.grantId);
    await revokeConnector(env.phone, second.id);
    expect((await rawMcp(env, before.body.access_token!, { id: 1, method: 'tools/list' })).status).toBe(401);
    // A refresh after the revoke issues nothing.
    expect((await token(env, { grant_type: 'refresh_token', client_id: s.clientId, refresh_token: before.body.refresh_token! })).body.error).toBe('invalid_grant');
    expect((await token(env, { grant_type: 'authorization_code', client_id: a.clientId, code, code_verifier: a.verifier, redirect_uri: REDIRECT })).body.error).toBe('invalid_grant');
  }, 30_000);

  it('(s3b check 3) a refresh in flight when the revoke commits issues nothing (the grant is checked again after the client lookup)', async () => {
    env = await connectorEnv();
    const s = await signIn(env);
    const auth = env.stack.host.connector.auth;
    // The revoke lands while the refresh awaits its client lookup.
    const resolve = auth.resolveClient.bind(auth);
    auth.resolveClient = async (id) => {
      const c = await resolve(id);
      env!.stack.host.mergeEntries([env!.phone.sign('revoke-connector', { grantId: s.grantId })], 'client');
      return c;
    };
    const r = await token(env, { grant_type: 'refresh_token', client_id: s.clientId, refresh_token: s.refresh });
    expect(r.body.error).toBe('invalid_grant');
    expect(r.body.access_token).toBeUndefined();
  }, 30_000);

  it('(s3b check 3) a dispatched send keeps its committed effect and receipt, and starts nothing new', async () => {
    env = await connectorEnv();
    const s = await signIn(env);
    const c = await mcpClient(env, s.access);
    const projects = (await call(c, 'read_board')).structuredContent!.projects as { id: string }[];
    const ws = ((await call(c, 'create_workspace', { project: projects[0]!.id, repo: 'acme/app', title: 'T' })).structuredContent as { id: string }).id;
    await until(() => env!.stack.host.machines.byWorkspace(ws)?.state === 'started', 10_000, 'started');
    // The revoke commits right after the send's effect committed on the workspace, before the adopt that would follow.
    const hooks = env.stack.host.workspaceHooks!;
    const forward = hooks.forward.bind(hooks);
    const kinds: string[] = [];
    hooks.forward = async (id, op, wake) => {
      kinds.push(String(op.kind));
      const r = await forward(id, op, wake);
      if (op.kind === 'send') env!.stack.host.mergeEntries([env!.phone.sign('revoke-connector', { grantId: s.grantId })], 'client');
      return r;
    };
    const res = await rawMcp(env, s.access, { id: 3, method: 'tools/call', params: { name: 'send_to_chat', arguments: { workspaceId: ws, chatId: 'fresh', text: 'one thing' } } });
    expect(res.status).toBe(401);
    expect(kinds).toEqual(['send']);
    // The effect stands: the chat exists with its turn, and the workspace kept the receipt.
    await until(() => Boolean(env!.stack.host.workspace?.rows().find((r) => r.workspaceId === ws)?.chats.fresh), 5000, 'chat');
    const chat = env.stack.host.workspace!.rows().find((r) => r.workspaceId === ws)!.chats.fresh!;
    expect(chat.owner).toBeNull();
    expect(audits(env, 'connector-call').at(-1)!.data).toMatchObject({ tool: 'send_to_chat', outcome: 'revoked' });
  }, 30_000);

  it('(s3b check 3) after restoring the host to a pre-revoke snapshot, the grant is refused once the host leaves hold, before any OAuth or tool path', async () => {
    env = await connectorEnv();
    const s = await signIn(env);
    const snap = env.stack.snapshot();
    await revokeConnector(env.phone, s.grantId);
    env.stack.restore(snap);
    const host = await env.stack.startHost({ connector: { relayFeatures: async () => ['log-kinds-open'], waitPollMs: 50 } });
    host.connector.setOrigin(env.origin);
    await until(() => host.relayMerged, 5000, 'merged');
    // In hold: the relay's log is merged and the revoke applied before anything is admitted.
    expect(host.hostState).toBe('hold');
    expect(host.connector.auth.grant(s.grantId)?.revokedAt).toBeTypeOf('number');
    const held = await rawMcp(env, s.access, { id: 1, method: 'tools/list' });
    expect(held.status).toBe(503);
    expect(held.headers.get('retry-after')).toBe('30');
    await resumeSession(env.phone);
    await until(() => !host.hold, 5000, 'attested');
    expect((await rawMcp(env, s.access, { id: 2, method: 'tools/list' })).status).toBe(401);
    expect((await token(env, { grant_type: 'refresh_token', client_id: s.clientId, refresh_token: s.refresh })).body.error).toBe('invalid_grant');
  }, 30_000);
});

describe('S3b: hold, Lock, limits and off by default', () => {
  it('(s3b check 7, partial: in-process; the TLS answer through the edge and the dropped ClientHello run in S3b-c’s e2e) a cold restart with no device online: 503 with Retry-After 30 and the stated body, nothing runs; after the phone attests, requests work', async () => {
    env = await connectorEnv();
    const s = await signIn(env);
    env.mac.close();
    env.phone.close();
    const host = await env.stack.startHost({ connector: { relayFeatures: async () => ['log-kinds-open'], waitPollMs: 50 } });
    host.connector.setOrigin(env.origin);
    await until(() => host.relayMerged, 5000, 'merged');
    const before = host.store.audit().length;
    for (const path of ['/mcp', '/.well-known/oauth-authorization-server', '/register', '/token']) {
      const res = await fetch(`${env.origin}${path}`, { method: path === '/mcp' || path === '/register' || path === '/token' ? 'POST' : 'GET', headers: { authorization: `Bearer ${s.access}` }, body: path === '/mcp' ? '{}' : path === '/register' || path === '/token' ? '' : undefined });
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('30');
      expect(await res.text()).toBe('Your cloud host is waiting for one of your devices.');
    }
    // Nothing ran: no call, no consent, no token was audited.
    expect(host.store.audit().slice(before).filter((a) => a.event.startsWith('connector'))).toEqual([]);
    await resumeSession(env.phone);
    await until(() => !host.hold, 5000, 'attested');
    expect((await rawMcp(env, s.access, { id: 1, method: 'tools/list' })).status).toBe(200);
  }, 30_000);

  it('(s3b check 13) off by default: a fresh host answers 503 and raises nothing; turning Assistants on against a relay without log-kinds-open is refused, with the reason', async () => {
    env = await connectorEnv({ on: false, relayFeatures: ['device-kinds', 'enroll'] });
    expect(env.stack.host.connector.on).toBe(false);
    expect(env.stack.host.connector.view()).toMatchObject({ on: false, grants: [] });
    const res = await fetch(`${env.origin}/.well-known/oauth-authorization-server`);
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('Assistants are off on this cloud host.');
    const refused = await setAssistants(env.phone, { on: true });
    expect(refused.view).not.toBe('applied');
    expect(refused.reason).toMatch(/log-kinds-open/);
    expect(env.stack.host.connector.on).toBe(false);
    expect(audits(env, 'assistants-refused')[0]!.data.reason).toMatch(/log-kinds-open/);
  }, 30_000);

  it('(s3b check 13) a host that does not enforce revoke-connector refuses to turn Assistants on', async () => {
    env = await connectorEnv({ on: false });
    const host = await env.stack.startHost({ features: { proto: 1, journal: 1, logKinds: ['owner-bound', 'add-client', 'remove-client', 'revoke-secret', 'lock'], connector: false }, connector: { relayFeatures: async () => ['log-kinds-open'] } });
    await until(() => host.relayMerged, 5000, 'merged');
    await resumeSession(env.phone);
    await until(() => !host.hold, 5000, 'attested');
    const refused = await setAssistants(env.phone, { on: true });
    expect(refused.reason).toMatch(/does not enforce revoke-connector/);
  }, 30_000);

  it('Lock revokes every grant and says so in the host-confirmed statement', async () => {
    env = await connectorEnv();
    const s = await signIn(env);
    const { lockCloud } = await import('./client/client-flows.js');
    await lockCloud(env.phone);
    expect(env.stack.host.connector.auth.grant(s.grantId)?.revokedAt).toBeTypeOf('number');
    expect(env.phone.lockStatement).toMatchObject({ kind: 'lock-confirm', connector: { grantsRevoked: 1, tunnelClosed: true } });
    expect(audits(env, 'locked')[0]!.data).toMatchObject({ connectorGrantsRevoked: 1, tunnelClosed: true });
  }, 30_000);

  it('(s3b check 10, partial: the front in-process; through the edge with the client address in S3b-c’s e2e) #566’s limits on unauthenticated endpoints hold on the cloud host', async () => {
    env = await connectorEnv();
    // A /register flood from one source is stopped by the front before the host sees a body.
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) {
      const r = await fetch(`${env.origin}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'x', redirect_uris: [REDIRECT] }) });
      statuses.push(r.status);
    }
    expect(statuses.filter((x) => x === 429).length).toBeGreaterThan(0);
    // Bodies over 1 MB never reach the host.
    const big = await fetch(`${env.origin}/mcp`, { method: 'POST', body: 'x'.repeat(1024 * 1024 + 10) });
    expect(big.status).toBe(413);
  }, 30_000);

  it('(s3b check 10) pending consent cards are capped per app: a third /authorize from one app is refused', async () => {
    env = await connectorEnv();
    const reg = await fetch(`${env.origin}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'x', redirect_uris: [REDIRECT] }) });
    const { client_id } = (await reg.json()) as { client_id: string };
    const q = () => new URLSearchParams({ response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256' });
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await fetch(`${env.origin}/authorize?${q()}`)).status);
    expect(statuses).toEqual([200, 200, 429]);
  }, 30_000);
});
