import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { answerCard } from './client/client-flows.js';
import { answerConsent, openConsentAsks, revokeConnector } from './client/assistants.js';
import { canary, until } from './testing/cloud-stack.js';
import { beginAuth, call, connectorEnv, consentOn, follow, mcpClient, rawMcp, REDIRECT, signIn, token, type ConnectorEnv } from './testing/connector-env.js';

/**
 * S3b, the security review of #624 (docs/system/self-hosted-cloud.md §17):
 * revoke during a wake, titles from message text, expired consent on every
 * path, phone-only approval, and refresh validation and rotation.
 */

let env: ConnectorEnv | null = null;
afterEach(async () => {
  await env?.close();
  env = null;
});

const audits = (e: ConnectorEnv, event: string) => e.stack.host.store.audit().filter((a) => a.event === event);

async function workspace(e: ConnectorEnv, access: string, title = 'Work') {
  const c = await mcpClient(e, access);
  const projects = (await call(c, 'read_board')).structuredContent!.projects as { id: string; name: string }[];
  const ws = ((await call(c, 'create_workspace', { project: projects.find((p) => p.name === 'alpha')!.id, repo: 'acme/app', title })).structuredContent as { id: string }).id;
  await until(() => e.stack.host.machines.byWorkspace(ws)?.state === 'started', 10_000, 'started');
  return { c, ws };
}

describe('S3b review: revoke during a wake (#624, 3)', () => {
  it('(s3b check 3) a send whose machine must wake first, revoked during the wake, dispatches nothing', async () => {
    env = await connectorEnv();
    const s = await signIn(env);
    const { c, ws } = await workspace(env, s.access);
    await env.pool.pool.stop(ws, 'idle');
    await until(() => env!.stack.host.machines.byWorkspace(ws)?.state === 'stopped', 10_000, 'stopped');
    const hooks = env.stack.host.workspaceHooks!;
    const hostOp = hooks.hostOp.bind(hooks);
    const forward = hooks.forward.bind(hooks);
    const forwarded: string[] = [];
    let wakes = 0;
    // The fake machine's agent can reconnect after the stop and mark the row started again; until the wake,
    // this workspace reads stopped, so the send always takes the wake path.
    const machines = env.stack.host.machines;
    const byWorkspace = machines.byWorkspace.bind(machines);
    machines.byWorkspace = (id) => {
      const row = byWorkspace(id);
      return id === ws && row && wakes === 0 ? { ...row, state: 'stopped' } : row;
    };
    hooks.forward = async (id, op, wake) => (forwarded.push(String(op.kind)), forward(id, op, wake));
    // The revoke lands while the machine wakes.
    hooks.hostOp = async (kind, op, ctx) => {
      if (kind !== 'wake') return hostOp(kind, op, ctx);
      wakes += 1;
      try {
        return await hostOp(kind, op, ctx);
      } finally {
        env!.stack.host.mergeEntries([env!.phone.sign('revoke-connector', { grantId: s.grantId })], 'client');
      }
    };
    const res = await rawMcp(env, s.access, { id: 1, method: 'tools/call', params: { name: 'send_to_chat', arguments: { workspaceId: ws, text: 'start work' } } });
    expect(wakes).toBe(1);
    expect(res.status).toBe(401);
    expect(forwarded).toEqual([]);
    expect(audits(env, 'connector-not-dispatched')[0]!.data).toMatchObject({ reason: 'revoked during wake', kind: 'send' });
    expect(env.stack.host.workspace?.rows().find((r) => r.workspaceId === ws)?.chats.main).toBeUndefined();
    await c.close();
  }, 60_000);
});

describe('S3b second review: no wake inside forward (#624, blocker)', () => {
  it('(s3b check 3) a first wake that fails is not retried inside forward: a revoke that would land during a second wake has nothing to race, and nothing is dispatched', async () => {
    env = await connectorEnv();
    const s = await signIn(env);
    const { c, ws } = await workspace(env, s.access);
    await env.pool.pool.stop(ws, 'idle');
    await until(() => env!.stack.host.machines.byWorkspace(ws)?.state === 'stopped', 10_000, 'stopped');
    const host = env.stack.host;
    const machineId = host.machines.byWorkspace(ws)!.machineId!;
    // Until a second wake runs, the machine reads stopped and has no control connection (the fake agent cannot reconnect early).
    let secondWakes = 0;
    const byWorkspace = host.machines.byWorkspace.bind(host.machines);
    host.machines.byWorkspace = (id) => {
      const row = byWorkspace(id);
      return id === ws && row && secondWakes === 0 ? { ...row, state: 'stopped' } : row;
    };
    const control = host.router.control.bind(host.router);
    host.router.control = (id) => (id === machineId && secondWakes === 0 ? null : control(id));
    // 1. The connector's own wake fails.
    const hooks = host.workspaceHooks!;
    const hostOp = hooks.hostOp.bind(hooks);
    hooks.hostOp = async (kind, op, ctx) => (kind === 'wake' ? { state: 'refused', outcome: { reason: 'test: the wake failed' } } : hostOp(kind, op, ctx));
    // 2. Any second wake (the old forward(…, wake: true)) is where the revoke lands.
    const deps = env.pool.pool.workspaces.deps;
    const wake = deps.wake!.bind(deps);
    deps.wake = async (id) => {
      secondWakes += 1;
      host.mergeEntries([env!.phone.sign('revoke-connector', { grantId: s.grantId })], 'client');
      return wake(id);
    };
    const res = await rawMcp(env, s.access, { id: 1, method: 'tools/call', params: { name: 'send_to_chat', arguments: { workspaceId: ws, text: 'start work' } } });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.text) as { result: { structuredContent?: { outcome?: string } } };
    expect(body.result.structuredContent?.outcome).toBe('owner-offline');
    expect(secondWakes).toBe(0);
    expect(audits(env, 'connector-not-dispatched').at(-1)!.data).toMatchObject({ reason: 'workspace not up after its wake', kind: 'send' });
    expect(host.workspace?.rows().find((r) => r.workspaceId === ws)?.chats.main).toBeUndefined();
    await c.close();
  }, 60_000);
});

describe('S3b review: no message text in a title (#624, 4)', () => {
  it('(s3b check 4) a first message never becomes the workspace title an assistant reads with cloud:read', async () => {
    env = await connectorEnv();
    const s = await signIn(env);
    const SECRET = canary();
    const { c, ws } = await workspace(env, s.access, 'Plain title');
    await call(c, 'send_to_chat', { workspaceId: ws, text: `${SECRET} is the first message` });
    await call(c, 'send_to_chat', { workspaceId: ws, chatId: 'other', text: `${SECRET} again` });
    await call(c, 'wait_for_turn', { workspaceId: ws, timeoutSeconds: 20 });
    // The chat's own title is still its first message (the board shows it on the person's devices) …
    await until(() => Boolean(env!.stack.host.workspace?.rows().find((r) => r.workspaceId === ws)?.chats.other), 5000, 'chat row');
    const reader = await signIn(env, { scope: 'cloud:read' });
    const bodies = await Promise.all(
      [
        { name: 'read_board', arguments: {} },
        { name: 'list_workspaces', arguments: {} },
        { name: 'get_workspace', arguments: { workspaceId: ws } },
      ].map((params, i) => rawMcp(env!, reader.access, { id: i + 1, method: 'tools/call', params }).then((r) => r.text)),
    );
    // … and the workspace's title, the only title an assistant sees, stays the one it was created with.
    expect(env.stack.host.machines.byWorkspace(ws)?.title).toBe('Plain title');
    for (const b of bodies) expect(b).not.toContain(SECRET);
    expect(JSON.parse(bodies[2]!).result.structuredContent.title).toBe('Plain title');
    await c.close();
  }, 60_000);
});

describe('S3b review: expired consent on every path (#624, 5)', () => {
  it('(s3b check 2) a browser poll after expiry resolves the card, and the phone’s late answer is refused with no applied receipt', async () => {
    const clock = { skew: 0 };
    env = await connectorEnv({ clock });
    const a = await beginAuth(env);
    await consentOn(env.phone, a.authRequestId);
    clock.skew = 11 * 60_000;
    // No sweep: the browser's poll is what notices.
    expect(await follow(env, a, 1)).toBeNull();
    expect(env.stack.host.journal.openAsks().some((x) => x.body.askId === a.authRequestId)).toBe(false);
    // catchUp() joins a catch-up already in flight, which can predate the resolution: catch up until it arrives.
    for (const end = Date.now() + 5000; openConsentAsks(env.phone).length > 0 && Date.now() < end; ) await env.phone.catchUp().then(() => new Promise((r) => setTimeout(r, 50)));
    expect(openConsentAsks(env.phone)).toEqual([]);
    expect(await answerConsent(env.phone, a.authRequestId, 'allow', a.code)).toMatchObject({ ok: false });
    expect(env.stack.host.connector.auth.listGrants()).toEqual([]);
    expect(Object.values(env.stack.host.store.receipts()).filter((r) => r.state === 'applied' && (r.outcome as { askId?: string })?.askId === a.authRequestId)).toEqual([]);
  }, 30_000);

  it('(s3b check 2) a card still open in the journal after its request expired is refused before commit, never "Allowed" with no grant', async () => {
    const clock = { skew: 0 };
    env = await connectorEnv({ clock });
    const a = await beginAuth(env);
    await consentOn(env.phone, a.authRequestId);
    // Expire the request without any path resolving the card (as a crash between the two would).
    const auth = env.stack.host.connector.auth as unknown as { pending: Map<string, unknown> };
    auth.pending.delete(a.authRequestId);
    const r = await answerCard(env.phone, a.authRequestId, 'allow');
    expect(r).toMatchObject({ view: 'refused', outcome: { reason: 'expired' } });
    expect(env.stack.host.connector.auth.listGrants()).toEqual([]);
    expect(audits(env, 'card-answered').filter((x) => x.data.askId === a.authRequestId)).toEqual([]);
  }, 30_000);
});

describe('S3b review: phone-only approval (#624, 6)', () => {
  it('(s3b check 6) the owner Mac’s signature on consent, merge or archive is refused; the phone’s is accepted', async () => {
    env = await connectorEnv();
    const a = await beginAuth(env);
    await consentOn(env.mac, a.authRequestId);
    const fromMac = await answerCard(env.mac, a.authRequestId, 'allow');
    expect(fromMac).toMatchObject({ view: 'refused', outcome: { reason: expect.stringMatching(/answer on your phone/) } });
    expect(env.stack.host.connector.auth.listGrants()).toEqual([]);
    await consentOn(env.phone, a.authRequestId);
    expect(await answerConsent(env.phone, a.authRequestId, 'allow', a.code)).toMatchObject({ ok: true });

    const s = await (async () => {
      const back = await follow(env!, a);
      const t = await token(env!, { grant_type: 'authorization_code', client_id: a.clientId, code: back!.searchParams.get('code')!, code_verifier: a.verifier, redirect_uri: REDIRECT });
      return t.body.access_token!;
    })();
    const { c, ws } = await workspace(env, s);
    const merge = (await call(c, 'ask_git', { workspaceId: ws, action: 'merge', pr: 3, base: 'main', headSha: 'f'.repeat(40) })).structuredContent as { askId: string };
    const archive = (await call(c, 'archive_workspace', { workspaceId: ws })).structuredContent as { askId: string };
    await env.mac.catchUp();
    for (const askId of [merge.askId, archive.askId]) {
      expect(await answerCard(env.mac, askId, 'allow')).toMatchObject({ view: 'refused' });
    }
    expect(audits(env, 'merge-approved')).toEqual([]);
    await env.phone.catchUp();
    expect(await answerCard(env.phone, merge.askId, 'allow')).toMatchObject({ view: 'applied' });
    await c.close();
  }, 60_000);
});

describe('S3b review: refresh validates before it consumes, then rotates atomically (#624, 7)', () => {
  it('a wrong resource or a wider scope leaves the refresh token usable; a good refresh replaces it in memory and on disk', async () => {
    env = await connectorEnv();
    const s = await signIn(env, { scope: 'cloud:read' });
    const wrongResource = await token(env, { grant_type: 'refresh_token', client_id: s.clientId, refresh_token: s.refresh, resource: 'https://elsewhere.example/mcp' });
    expect(wrongResource.body.error).toBe('invalid_target');
    const wider = await token(env, { grant_type: 'refresh_token', client_id: s.clientId, refresh_token: s.refresh, scope: 'cloud:read cloud:write' });
    expect(wider.body.error).toBe('invalid_scope');
    // Still usable after both refusals.
    const good = await token(env, { grant_type: 'refresh_token', client_id: s.clientId, refresh_token: s.refresh });
    expect(good.status).toBe(200);
    expect(good.body.scope).toBe('cloud:read');
    // Rotated: the old one is gone, in memory and in the file, and exactly one refresh token remains for the grant.
    expect((await token(env, { grant_type: 'refresh_token', client_id: s.clientId, refresh_token: s.refresh })).body.error).toBe('invalid_grant');
    const onDisk = JSON.parse(readFileSync(join(env.stack.dataDir, 'connector.json'), 'utf8')) as { tokens: { grantId: string; kind: string }[] };
    expect(onDisk.tokens.filter((t) => t.grantId === s.grantId && t.kind === 'refresh')).toHaveLength(1);
    expect((await rawMcp(env, good.body.access_token!, { id: 1, method: 'tools/list' })).status).toBe(200);
    await revokeConnector(env.phone, s.grantId);
  }, 30_000);
});
