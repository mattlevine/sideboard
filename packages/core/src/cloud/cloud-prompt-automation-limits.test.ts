import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startGithubEnv, type GithubEnv } from './testing/github-env.js';
import { closeEnv, launchIn, rpcError, setup as startMcp, audits } from './testing/mcp-env.js';
import { agentRpc } from './testing/mcp-upstream.js';
import { setMcpPolicy } from './client/client-flows.js';

/**
 * What a turn in a prompt automation's workspace may not do on its own
 * (docs/system/cloud-automations-prompts.md): the same limits as a taken-over
 * workspace, set by `promptAutomation` on the machine row alone.
 */

let env: GithubEnv | undefined;
afterEach(async () => {
  await env?.close();
  env = undefined;
  await closeEnv();
});

const promptAutomation = { id: 'morning-notes', macPath: null, sealed: false };

describe('a prompt automation’s workspace', () => {
  it('pushes a branch and opens a pull request, but neither merges nor comments', async () => {
    env = await startGithubEnv({ askMs: 3000 });
    const m = await env.machine();
    const launch = await m.launch();
    const pr = env.fake.openPr({ head: 'armed' });
    env.stack.host.machines.update(m.workspaceId, { promptAutomation });
    const call = (method: string, path: string, body?: unknown) => m.request(method, path, { token: launch.token, body });
    const co = join(env.dir, 'co');
    expect(await m.run(launch.env, env.dir, 'git', 'clone', '-q', 'https://github.com/owner/repo.git', 'co')).toMatchObject({ code: 0 });
    const sh = (script: string) => m.run(launch.env, co, 'sh', '-c', script);
    expect(await sh('git checkout -qb notes && echo made-up > f && git add f && git commit -qm one && git push -q origin notes')).toMatchObject({ code: 0 });
    expect((await sh('git push origin HEAD:main')).code).not.toBe(0);
    expect((await call('POST', '/repos/owner/repo/pulls', { head: 'notes', base: 'main', title: 't', body: 'b', draft: true })).status).toBe(201);

    const merged = await call('PUT', `/repos/owner/repo/pulls/${pr.number}/merge`, { sha: env.fake.sha('owner/repo', 'armed') });
    const commented = await call('POST', `/repos/owner/repo/issues/${pr.number}/comments`, { body: 'x' });
    expect([merged.status, commented.status]).toEqual([403, 403]);
    expect(env.fake.merges).toEqual([]);
    // Refused outright: no card asks the person to merge for it.
    expect(env.audits('merge-ask')).toEqual([]);
  }, 90_000);

  it('asks before an MCP write, even where the project allows writes', async () => {
    const e = await startMcp();
    const { stack, origin, phone, upA } = e;
    const a = await launchIn('a');
    await agentRpc(origin, 'srv-a', a.bearer, 'tools/list');
    const call = (name: string) => agentRpc(origin, 'srv-a', a.bearer, 'tools/call', { name, arguments: { id: 1 } });
    await setMcpPolicy(phone, { project: '/repo/a', mcpWrite: 'allow' });
    await setMcpPolicy(phone, { serverId: 'srv-a', marks: { close_issue: 'safe' } });
    stack.host.machines.update('ws_alpha001', { promptAutomation });
    stack.host.mcpBroker.gate.askMs = 600;
    expect((await call('list_issues')).body?.result).toBeTruthy();
    expect(rpcError((await call('close_issue')).body)?.message).toMatch(/No one answered/);
    expect(upA.calls.map((c) => c.tool)).toEqual(['list_issues']);
    expect(audits(stack, 'mcp-ask')).toHaveLength(1);
  }, 30_000);
});
