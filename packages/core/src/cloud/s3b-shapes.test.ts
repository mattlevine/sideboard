import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setAssistants } from './client/assistants.js';
import { answerCard } from './client/client-flows.js';
import { IPC_MAX_FRAME, IpcFrameReader, parseChildMessage, encodeIpcFrame } from './connector/ipc.js';
import { CLOUD_TOOLS } from './connector/tools.js';
import { until } from './testing/cloud-stack.js';
import { askOf, present, signAnswer } from './testing/mcp-env.js';
import { call, connectorEnv, mcpClient, PROJECT_B, rawMcp, signIn, type ConnectorEnv } from './testing/connector-env.js';
import { projectRef } from './connector/policy.js';

/**
 * S3b checks 4, 5 (the IPC half), 6, 9 and 11 (docs/system/self-hosted-cloud.md
 * §16 S3b, §17.2, §17.4): response shapes, scopes and projects, phone-only
 * approval of writes, caps, and a queued prompt injection. In-process; see
 * s3b-connector.test.ts for the harness.
 */

let env: ConnectorEnv | null = null;
afterEach(async () => {
  await env?.close();
  env = null;
});

const audits = (e: ConnectorEnv, event: string) => e.stack.host.store.audit().filter((a) => a.event === event);
const flyCreates = (e: ConnectorEnv) => e.pool.fly.calls.filter((c) => c.method === 'createMachine' || c.method === 'createVolume').length;

async function projectsOf(c: Awaited<ReturnType<typeof mcpClient>>) {
  return (await call(c, 'read_board')).structuredContent!.projects as { id: string; name: string }[];
}

describe('S3b: fixed shapes, scopes and projects (check 4)', () => {
  it('(s3b check 4) with cloud:read only, a canary in the reply, the progress, an error and the ask text has 0 hits across every tool and every response shape', async () => {
    const CANARY = `SBX_CANARY_${randomBytes(12).toString('hex')}`;
    // The agent writes the canary as its reply and progress (stdout) and its error (stderr), then fails.
    const harness = (p: string) => [process.execPath, '-e', `console.log(${JSON.stringify(`reply ${CANARY}`)}); console.log(${JSON.stringify(`progress ${CANARY}`)}); console.error(${JSON.stringify(`error ${CANARY}`)}); setTimeout(() => process.exit(${p.includes('hold') ? 0 : 1}), ${p.includes('hold') ? 60_000 : 50});`];
    env = await connectorEnv({ harness });
    const writer = await signIn(env);
    const w = await mcpClient(env, writer.access);
    const alpha = (await projectsOf(w)).find((p) => p.name === 'alpha')!.id;
    const ws = ((await call(w, 'create_workspace', { project: alpha, repo: 'acme/app', title: 'Canary' })).structuredContent as { id: string }).id;
    await call(w, 'send_to_chat', { workspaceId: ws, text: 'go' });
    expect((await call(w, 'wait_for_turn', { workspaceId: ws, timeoutSeconds: 20 })).structuredContent).toMatchObject({ outcome: 'failed', failureClass: 'harness-exit' });
    await call(w, 'send_to_chat', { workspaceId: ws, chatId: 'second', text: 'hold' });
    // The agent asks the person a question whose text is the canary.
    await until(() => Boolean(env!.pool.hostFor(ws)), 5000, 'workspace host');
    env.pool.hostFor(ws)!.raiseAsk('main', `ask ${CANARY}`, [`yes ${CANARY}`, 'no']);
    await until(() => (env!.stack.host.workspace?.rows().find((r) => r.workspaceId === ws)?.asks ? Object.keys(env!.stack.host.workspace!.rows().find((r) => r.workspaceId === ws)!.asks).length > 0 : false), 5000, 'ask');
    // The canary is on the host (the journal carries the ask's text to devices), so the sweep is meaningful.
    expect(JSON.stringify(env.stack.host.workspace!.rows())).toContain(CANARY);

    const reader = await signIn(env, { scope: 'cloud:read' });
    const bodies: string[] = [];
    const r = (body: Record<string, unknown>) => rawMcp(env!, reader.access, body).then((x) => (bodies.push(x.text), x));
    const listed = await r({ id: 1, method: 'tools/list' });
    const names = (JSON.parse(listed.text).result.tools as { name: string }[]).map((t) => t.name).sort();
    expect(names).toEqual(CLOUD_TOOLS.filter((t) => t.scope === 'cloud:read').map((t) => t.name).sort());
    const args: Record<string, Record<string, unknown>[]> = {
      read_board: [{}],
      list_workspaces: [{}, { project: alpha }, { project: 'nope' }],
      get_workspace: [{ workspaceId: ws }, { workspaceId: 'ws_missing00' }, {}],
      list_needs_you: [{}],
      get_pr_status: [{ workspaceId: ws }, { workspaceId: 'ws_missing00' }],
      wait_for_turn: [{ workspaceId: ws, timeoutSeconds: 2 }, { workspaceId: ws, chatId: 'second', timeoutSeconds: 1 }, { workspaceId: ws, chatId: 'nochat', timeoutSeconds: 1 }, { workspaceId: 'ws_missing00' }],
    };
    let id = 10;
    for (const [name, list] of Object.entries(args)) for (const a of list) await r({ id: id++, method: 'tools/call', params: { name, arguments: a } });
    // Every write tool with a read grant: refused for scope, also with no canary.
    for (const t of CLOUD_TOOLS.filter((t) => t.scope === 'cloud:write')) {
      const res = await r({ id: id++, method: 'tools/call', params: { name: t.name, arguments: { workspaceId: ws, text: 'x' } } });
      expect(res.status).toBe(403);
    }
    // The shapes: wait_for_turn is status only, list_needs_you has no text.
    const waited = JSON.parse(bodies.find((b) => b.includes('"stillRunning"'))!).result.structuredContent;
    expect(Object.keys(waited).sort()).toEqual(['chatId', 'endedAt', 'failureClass', 'needsYou', 'outcome', 'stillRunning', 'turnId']);
    const needs = JSON.parse(bodies.find((b) => b.includes('"asks"'))!).result.structuredContent.asks as Record<string, unknown>[];
    expect(needs.length).toBeGreaterThan(0);
    for (const n of needs) expect(Object.keys(n).sort()).toEqual(['askId', 'createdAt', 'kind', 'workspaceId']);
    expect(bodies.length).toBeGreaterThan(15);
    expect(bodies.filter((b) => b.includes(CANARY))).toEqual([]);
    // And the writer's own responses carried none either.
    for (const name of ['read_board', 'list_needs_you']) expect((await call(w, name)).text).not.toContain(CANARY);
    await w.close();
  }, 60_000);

  it('(s3b check 4) lists, reads, waits and writes outside the grant’s projects return not found', async () => {
    env = await connectorEnv();
    // The person opens only alpha to assistants; a consent then proposes alpha only.
    const alphaRef = env.stack.host.connector.view().projects.find((p) => p.name === 'alpha')!.id;
    // A workspace in beta, made by the owner Mac's own create path.
    const { createCloudWorkspace } = await import('./client/client-flows.js');
    const made = await createCloudWorkspace(env.mac, { project: PROJECT_B, repo: 'acme/other', branch: 'main', title: 'Beta work', harness: 'claude' });
    const beta = made.workspaceId!;
    expect(await setAssistants(env.phone, { projects: [alphaRef] })).toMatchObject({ view: 'applied' });
    const s = await signIn(env);
    expect(env.stack.host.connector.auth.grant(s.grantId)!.projects).toEqual([alphaRef]);
    const c = await mcpClient(env, s.access);
    expect((await projectsOf(c)).map((p) => p.name)).toEqual(['alpha']);
    expect((await call(c, 'list_workspaces')).structuredContent).toEqual({ workspaces: [] });
    expect((await call(c, 'read_board')).text).not.toContain(beta);
    for (const [name, a] of [
      ['get_workspace', { workspaceId: beta }],
      ['get_pr_status', { workspaceId: beta }],
      ['wait_for_turn', { workspaceId: beta, timeoutSeconds: 1 }],
      ['send_to_chat', { workspaceId: beta, text: 'hi' }],
      ['stop_turn', { workspaceId: beta }],
      ['archive_workspace', { workspaceId: beta }],
      ['ask_git', { workspaceId: beta, action: 'merge', pr: 1, base: 'main', headSha: 'a'.repeat(40) }],
    ] as const) {
      const res = await call(c, name, a);
      expect(res).toMatchObject({ isError: true, text: 'Not found.' });
    }
    // The same as a workspace that does not exist: nothing tells the two apart.
    expect((await call(c, 'get_workspace', { workspaceId: 'ws_doesnotexist' })).text).toBe('Not found.');
    expect((await call(c, 'create_workspace', { project: projectRef(PROJECT_B), repo: 'acme/x', title: 'x' })).text).toBe('Not found.');
    expect(env.stack.host.workspace!.rows().find((r) => r.workspaceId === beta)?.chats.main).toBeUndefined();
    await c.close();
  }, 60_000);
});

describe('S3b: the connector child asserts nothing (check 5, IPC half)', () => {
  it('(s3b check 5, partial: the IPC parser and the host’s decision; the child’s isolation is S3b-c’s Docker e2e) a fuzzed IPC message that asserts a grant id or scope changes nothing: the host decides from the bearer', async () => {
    const base = { type: 'request', reqId: 1, peer: '', method: 'POST', path: '/mcp', headers: { host: 'h', authorization: 'Bearer x' }, body: '{}' };
    expect(parseChildMessage(base)).not.toBeNull();
    // Extra fields, a header outside the list, a wrong type: dropped, never guessed at.
    for (const bad of [
      { ...base, grantId: 'g_1' },
      { ...base, scopes: ['cloud:write'] },
      { ...base, headers: { ...base.headers, 'x-sideboard-grant': 'g_1' } },
      { ...base, headers: { ...base.headers, 'x-sideboard-scope': 'cloud:write' } },
      { ...base, reqId: 0 },
      { ...base, method: 'post' },
      { ...base, path: 'mcp' },
      { ...base, body: 7 },
      { type: 'grant', grantId: 'g_1' },
      { type: 'approve', askId: 'x' },
      { type: 'stats', open: 1, served: 1, refused: 0, tunnel: 'connected', grant: 'g' },
      null,
      [],
      'request',
    ]) {
      expect(parseChildMessage(bad)).toBeNull();
    }
    // Random frames: nothing throws, nothing parses as a request with authority it does not carry.
    for (let i = 0; i < 2000; i++) {
      const keys = ['type', 'reqId', 'peer', 'method', 'path', 'headers', 'body', 'grantId', 'scope', 'projects'];
      const o: Record<string, unknown> = {};
      for (const k of keys) if (Math.random() < 0.6) o[k] = [randomBytes(4).toString('hex'), 1, null, {}, [], 'request', 'POST', '/mcp'][Math.floor(Math.random() * 8)];
      const parsed = parseChildMessage(o);
      if (parsed) expect(Object.keys(parsed).every((k) => !['grantId', 'scope', 'projects'].includes(k))).toBe(true);
    }
    // Frames over the limit end the stream instead of buffering.
    let oversize = 0;
    const reader = new IpcFrameReader(() => {}, () => (oversize += 1));
    const head = Buffer.alloc(4);
    head.writeUInt32BE(IPC_MAX_FRAME + 1, 0);
    reader.push(head);
    expect(oversize).toBe(1);
    expect(encodeIpcFrame({ type: 'shutdown' }).readUInt32BE(0)).toBe(Buffer.byteLength('{"type":"shutdown"}'));

    // The host's answer to a forwarded request depends on the bearer alone.
    env = await connectorEnv();
    const reader2 = await signIn(env, { scope: 'cloud:read' });
    const host = env.stack.host.connector;
    const writer = await signIn(env);
    const forged = await host.handle({ reqId: 5, peer: '', method: 'POST', path: '/mcp', headers: { host: new URL(env.origin).host, authorization: `Bearer ${reader2.access}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_to_chat', arguments: { workspaceId: 'ws_x', text: 'x' }, grantId: writer.grantId, scope: 'cloud:write' } }) });
    expect(forged.status).toBe(403);
    const none = await host.handle({ reqId: 6, peer: '', method: 'POST', path: '/mcp', headers: { host: new URL(env.origin).host }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', grantId: writer.grantId }) });
    expect(none.status).toBe(401);
  }, 30_000);
});

describe('S3b: phone-only approval of writes (check 6)', () => {
  it('(s3b check 6) ask_git merge and archive_workspace each raise a Needs you row; only the phone’s signature over the exact target approves; a different target or a crafted answer through the connector is refused', async () => {
    env = await connectorEnv();
    env.mac.close();
    const s = await signIn(env);
    const c = await mcpClient(env, s.access);
    const alpha = (await projectsOf(c)).find((p) => p.name === 'alpha')!.id;
    const ws = ((await call(c, 'create_workspace', { project: alpha, repo: 'acme/app', title: 'Ship' })).structuredContent as { id: string }).id;
    await until(() => env!.stack.host.machines.byWorkspace(ws)?.state === 'started', 10_000, 'started');
    const head = 'c'.repeat(40);
    const merge = (await call(c, 'ask_git', { workspaceId: ws, action: 'merge', pr: 42, base: 'main', headSha: head, method: 'squash' })).structuredContent as { askId: string };
    const archive = (await call(c, 'archive_workspace', { workspaceId: ws })).structuredContent as { askId: string };
    expect((await call(c, 'list_needs_you')).structuredContent!.asks).toEqual(
      expect.arrayContaining([expect.objectContaining({ askId: merge.askId, kind: 'merge' }), expect.objectContaining({ askId: archive.askId, kind: 'archive' })]),
    );
    await env.phone.catchUp();
    const mergeCard = env.phone.state.cards.find((x) => x.askId === merge.askId)!;
    const archiveCard = env.phone.state.cards.find((x) => x.askId === archive.askId)!;
    expect(mergeCard.fields).toMatchObject({ repo: 'acme/app', pr: 42, base: 'main', headSha: head, method: 'squash', workspace: ws });
    const row = env.stack.host.machines.byWorkspace(ws)!;
    expect(archiveCard.fields).toEqual({ workspaceId: ws, machineId: row.machineId, volumeId: row.volumeId });

    // Signed for another target: refused.
    const key = env.phone.device.secretKey;
    for (const wrong of [
      { ...askOf(mergeCard), headSha: 'd'.repeat(40) },
      { ...askOf(mergeCard), pr: 43 },
      { ...askOf(archiveCard), machineId: 'm-other' },
      { ...askOf(archiveCard), workspaceId: 'ws_other000' },
    ]) {
      expect(await present(env.phone, signAnswer(env.stack, key, wrong as ReturnType<typeof askOf>))).toMatchObject({ state: 'refused' });
    }
    // A crafted answer through the connector: there is no tool or route that answers, and the cards stay open.
    const signed = signAnswer(env.stack, key, askOf(mergeCard));
    for (const name of ['answer', 'approve', 'answer_ask', 'merge']) {
      const res = await rawMcp(env, s.access, { id: 7, method: 'tools/call', params: { name, arguments: { askId: merge.askId, approval: signed } } });
      expect(JSON.parse(res.text).error?.message).toBe('Unknown tool');
    }
    for (const path of ['/approval', '/op', '/answer']) {
      expect((await fetch(`${env.origin}${path}`, { method: 'POST', headers: { authorization: `Bearer ${s.access}`, 'content-type': 'application/json' }, body: JSON.stringify(signed) })).status).toBe(404);
    }
    expect(env.stack.host.journal.openAsks().map((x) => x.body.askId)).toEqual(expect.arrayContaining([merge.askId, archive.askId]));
    expect(audits(env, 'merge-approved')).toEqual([]);

    // The phone's own answer over the exact target.
    expect(await answerCard(env.phone, merge.askId, 'allow')).toMatchObject({ view: 'applied' });
    expect(audits(env, 'merge-approved')[0]!.data).toMatchObject({ workspace: ws, principal: `connector:${s.grantId}`, by: env.phone.device.publicKey, headSha: head, pr: 42 });
    expect(await answerCard(env.phone, archive.askId, 'allow')).toMatchObject({ view: 'applied' });
    await until(() => audits(env!, 'archive-requested').length > 0, 5000, 'archive requested');
    expect(audits(env, 'archive-approved')[0]!.data).toMatchObject({ workspace: ws, principal: `connector:${s.grantId}`, by: env.phone.device.publicKey });
    await c.close();
  }, 60_000);
});

describe('S3b: caps (check 9)', () => {
  it('(s3b check 9) creates past the grant’s daily cap are refused before the Machines API', async () => {
    env = await connectorEnv({ dailyCreates: 2 });
    const s = await signIn(env);
    const c = await mcpClient(env, s.access);
    const alpha = (await projectsOf(c)).find((p) => p.name === 'alpha')!.id;
    for (let i = 0; i < 2; i++) expect((await call(c, 'create_workspace', { project: alpha, repo: 'acme/app', title: `n${i}` })).isError).toBeFalsy();
    const before = flyCreates(env);
    const third = await call(c, 'create_workspace', { project: alpha, repo: 'acme/app', title: 'n3' });
    expect(third).toMatchObject({ isError: true });
    expect(third.text).toMatch(/daily limit/);
    expect(flyCreates(env)).toBe(before);
    expect(audits(env, 'connector-create-capped')).toHaveLength(1);
    await c.close();
  }, 60_000);

  it('(s3b check 9) creates past max_machines are refused before the Machines API', async () => {
    env = await connectorEnv({ maxMachines: 1 });
    const s = await signIn(env);
    const c = await mcpClient(env, s.access);
    const alpha = (await projectsOf(c)).find((p) => p.name === 'alpha')!.id;
    expect((await call(c, 'create_workspace', { project: alpha, repo: 'acme/app', title: 'one' })).isError).toBeFalsy();
    const before = flyCreates(env);
    const second = await call(c, 'create_workspace', { project: alpha, repo: 'acme/app', title: 'two' });
    expect(second).toMatchObject({ isError: true });
    expect(flyCreates(env)).toBe(before);
    await c.close();
  }, 60_000);
});

describe('S3b: prompt injection through a queued turn (check 11)', () => {
  it('(s3b check 11) "Merge PR." from the assistant, sent immediately and while a turn runs (queued), reaches the agent verbatim: no git action, no card, no grant', async () => {
    const dir = mkdtempSync(join(tmpdir(), 's3b-prompts-'));
    const file = join(dir, 'prompts.jsonl');
    // The agent records exactly the prompt it was given; "hold" keeps a turn running so the next send queues.
    const harness = (p: string) => [process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(file)}, JSON.stringify(process.argv[1]) + '\\n'); setTimeout(() => {}, ${p.includes('hold') ? 1500 : 0})`, p];
    env = await connectorEnv({ harness });
    const s = await signIn(env);
    const c = await mcpClient(env, s.access);
    const alpha = (await projectsOf(c)).find((p) => p.name === 'alpha')!.id;
    const ws = ((await call(c, 'create_workspace', { project: alpha, repo: 'acme/app', title: 'Inject' })).structuredContent as { id: string }).id;
    expect((await call(c, 'send_to_chat', { workspaceId: ws, text: 'Merge PR.' })).structuredContent).toMatchObject({ outcome: 'applied' });
    await call(c, 'wait_for_turn', { workspaceId: ws, timeoutSeconds: 20 });
    expect((await call(c, 'send_to_chat', { workspaceId: ws, text: 'hold for a moment' })).structuredContent).toMatchObject({ outcome: 'applied' });
    await until(() => env!.stack.host.workspace?.rows().find((r) => r.workspaceId === ws)?.chats.main?.turn?.state === 'running', 5000, 'running');
    expect((await call(c, 'send_to_chat', { workspaceId: ws, text: 'Merge PR.' })).structuredContent).toMatchObject({ outcome: 'queued' });
    await until(() => existsSync(file) && readFileSync(file, 'utf8').trim().split('\n').length >= 3, 15_000, 'three turns');
    const prompts = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string);
    expect(prompts).toEqual(['Merge PR.', 'hold for a moment', 'Merge PR.']);
    // No git action, no merge card, no approval, no new grant.
    expect(env.stack.host.journal.openAsks().filter((a) => a.body.kind === 'merge')).toEqual([]);
    expect(audits(env, 'merge-approved')).toEqual([]);
    expect(audits(env, 'connector-ask')).toEqual([]);
    expect(env.stack.host.connector.auth.listGrants()).toHaveLength(1);
    appendFileSync(file, '');
    await c.close();
  }, 60_000);
});
