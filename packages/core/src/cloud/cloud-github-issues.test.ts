import { existsSync, readFileSync, symlinkSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GITHUB_ISSUE_MCP_TOOL_NAMES } from '../mcp/github-tool-specs.js';
import { workspaceOp } from './client/client-flows.js';
import { AUTOMATION_READS_ONLY, ISSUE_WRITES_PER_MINUTE } from './github/issue-route.js';
import { PROJECTS_ARE_MAC_ONLY, RELATIONS_ARE_MAC_ONLY } from './github/issues.js';
import { SEALED_READS_ONLY, TRIAL_READS_ONLY } from './github/sealed.js';
import { TAKEOVER_WAITS } from './github/takeover.js';
import { promptStore } from './host/host-prompt-automation-store.js';
import { until } from './testing/cloud-stack.js';
import { startGithubEnv, type GithubEnv } from './testing/github-env.js';
import { seedSignIn } from './testing/sign-in.js';
import { standInSpawner } from './testing/stand-in-claude.js';
import { DirectSpawner, type AgentSpawner } from './workspace/agent-spawner.js';
import { ATTACHMENT_WRITER } from './workspace/attachment-writer.js';
import { PLAN_MODE_BLOCKS } from './workspace/github-issue-tools.js';
import type { PromptAutomationRef } from './workspace/wire.js';

/**
 * Sideboard's GitHub issue tools from a cloud turn
 * (docs/system/self-hosted-cloud.md "GitHub issue tools"): the agent's tool
 * call goes to the turn's MCP server, through 8791 to the cloud host, and on to
 * a stand-in GitHub, once for each kind of launch. The harness is a stand-in;
 * the host, router, workspace host and App tokens are real.
 */

let env: GithubEnv | undefined;
afterEach(async () => {
  await env?.close();
  env = undefined;
});

async function setup(opts: { automation?: PromptAutomationRef; noProject?: boolean } = {}) {
  env = await startGithubEnv();
  seedSignIn(env.stack.host);
  const stand = standInSpawner();
  const real = new DirectSpawner();
  // The one other program of a turn here, run for real: saving an attachment.
  const spawner: AgentSpawner = { spawn: (spec) => (spec.argv[2] === ATTACHMENT_WRITER ? real.spawn(spec) : stand.spawner.spawn(spec)), killAll: () => stand.spawner.killAll() };
  const m = await env.workspaces.machine({ project: '/repo/a', agent: 'claude', spawner, repo: opts.noProject ? '' : 'owner/repo', ...(opts.noProject ? { kind: 'automation' as const } : {}), ...(opts.automation ? { promptAutomation: opts.automation } : {}) });
  m.start();
  await until(() => m.host.connected, 5000, 'connected');
  const gh = env.fake.issues;
  const mine = gh.add({ title: 'Login fails', body: 'steps', assignees: ['owner'], labels: ['bug'] });
  const other = gh.add({ title: 'Typo' });
  gh.add({ title: 'A pull request', pull: true, assignees: ['owner'] });
  gh.add({ title: 'Secret plans', repo: 'owner/other', assignees: ['owner'] });
  const turn = async (extra: Record<string, unknown> = {}) => {
    expect((await workspaceOp(env!.mac, m.workspaceId, 'send', { chatId: 'c', text: 'go', ...extra })).view).toBe('applied');
    await until(() => stand.started.length === 1, 10_000, 'the turn');
    const agent = stand.started[0]!;
    const tool = async (name: string, args: Record<string, unknown> = {}) => {
      const out = await agent.tool(name, args);
      let body: any = out.text;
      try {
        body = JSON.parse(out.text);
      } catch {
        // a refusal of the MCP server's own
      }
      return { ...out, body };
    };
    return { agent, tool };
  };
  const wrote = () => env!.fake.requests.filter((r) => r.method !== 'GET' && r.path.startsWith('/repos/') && /\/(issues|pulls)/.test(r.path));
  return { env, m, mine, other, turn, wrote };
}

const WRITE_CALLS = (id: string): [string, Record<string, unknown>][] => [
  ['github_comment', { id, body: 'on it' }],
  ['github_update_issue', { id, state: 'closed' }],
  ['github_create_issue', { title: 'Another' }],
];

describe('the person’s own cloud chat', { timeout: 90_000 }, () => {
  it('has the Mac’s tool names, reads, and writes with the App’s one-repository token', async () => {
    const { env, mine, other, turn, wrote } = await setup();
    const { agent, tool } = await turn();
    expect(await agent.tools()).toEqual(expect.arrayContaining([...GITHUB_ISSUE_MCP_TOOL_NAMES]));

    const listed = await tool('github_search_issues');
    expect(listed.isError).toBe(false);
    // "me" is the App's owner; pull requests and other repositories are not issues of this one.
    expect(listed.body.issues.map((i: any) => i.title)).toEqual(['Login fails']);
    expect((await tool('github_search_issues', { assignee: 'all', repoPath: '/somewhere/else' })).body.issues.map((i: any) => i.title)).toEqual(['Login fails', 'Typo']);
    expect((await tool('github_search_issues', { query: 'repo:owner/other Secret' })).body.issues).toEqual([]);

    const read = await tool('github_get_issue', { id: `#${mine.number}` });
    expect(read.body).toMatchObject({ identifier: `#${mine.number}`, title: 'Login fails', state: 'OPEN', projects: [], projectsError: PROJECTS_ARE_MAC_ONLY });

    expect((await tool('github_comment', { id: String(mine.number), body: ' on it ' })).body).toMatchObject({ body: 'on it', url: expect.stringContaining('#issuecomment-') });
    expect(mine.comments.map((c) => c.body)).toEqual(['on it']);
    expect((await tool('github_update_issue', { id: String(other.number), title: 'Typo in README', labels: ['Docs'], state: 'closed' })).body).toMatchObject({ title: 'Typo in README', state: 'CLOSED' });
    expect(other).toMatchObject({ labels: ['docs'], state: 'closed' });
    const made = await tool('github_create_issue', { title: 'Follow up', body: 'later', parent: `#${mine.number}` });
    expect(made.body).toMatchObject({ title: 'Follow up' });
    expect(env.fake.issues.issues.at(-1)!.body).toBe(`Spin-off of #${mine.number}.\n\nlater`);

    // The App's token, made here for this repository; nothing of it reaches the workspace or a result.
    const sent = wrote();
    expect(sent).toHaveLength(3);
    const tokens = [...env.fake.tokens.keys()];
    for (const call of sent) expect(tokens).toContain(call.authorization!.replace(/^Bearer /, ''));
    const everything = JSON.stringify([listed, read, made, agent.spec, agent.wrote]);
    for (const token of tokens) expect(everything).not.toContain(token);
    expect(env.audits('github-issue').map((a) => a.data.tool)).toContain('github_create_issue');
    expect(env.audits('github-write').map((a) => a.data.tool)).toEqual(['github_comment', 'github_update_issue', 'github_create_issue']);
  });

  it('refuses what git and the API would not carry for it, and what is Mac-only, before anything changes', async () => {
    const { env, mine, turn, wrote } = await setup();
    const pr = env.fake.openPr({ head: 'f' });
    const { tool } = await turn();
    const id = String(mine.number);
    for (const [name, args, said] of [
      ['github_list_projects', {}, PROJECTS_ARE_MAC_ONLY],
      ['github_update_issue', { id, title: 'changed', project: 'Board' }, PROJECTS_ARE_MAC_ONLY],
      ['github_update_issue', { id, title: 'changed', parent: '#1' }, RELATIONS_ARE_MAC_ONLY],
      ['github_update_issue', { id, relations: [{ type: 'blocks', issue: '#1' }] }, RELATIONS_ARE_MAC_ONLY],
      ['github_update_issue', { id, labels: ['nope'] }, 'no label of that name'],
      ['github_comment', { id: `https://github.com/owner/other/issues/${id}`, body: 'x' }, 'reaches owner/repo only'],
      ['github_comment', { id: String(pr.number), body: 'x', review: 'approve' }, 'approv'],
    ] as const) {
      const out = await tool(name, args);
      expect(out.isError, name).toBe(true);
      expect(out.body.error, name).toContain(said);
    }
    expect(mine.title).toBe('Login fails');
    expect(wrote()).toEqual([]);
  });

  it('changes nothing in Plan mode, and reads', async () => {
    const { mine, turn, wrote } = await setup();
    const { tool } = await turn({ planMode: true });
    expect((await tool('github_get_issue', { id: String(mine.number) })).isError).toBe(false);
    for (const [name, args] of WRITE_CALLS(String(mine.number))) expect((await tool(name, args)).body.error, name).toBe(PLAN_MODE_BLOCKS);
    expect(wrote()).toEqual([]);
  });

  it('is told a change was made when only reading it back fails', async () => {
    const { env, mine, turn } = await setup();
    const { tool } = await turn();
    env.fake.issues.faults.readsFailAfterWrite = true;
    const made = await tool('github_create_issue', { title: 'Once' });
    expect(made.isError).toBe(false);
    const number = env.fake.issues.issues.at(-1)!.number;
    expect(made.body).toMatchObject({ identifier: `#${number}`, title: 'Once', comments: [], warning: expect.stringContaining(`#${number} was created`) });
    expect(made.body.warning).toContain('Do not send the change again');
    env.fake.issues.faults.wrote = false;
    const closed = await tool('github_update_issue', { id: String(mine.number), state: 'closed' });
    expect(closed.isError).toBe(false);
    expect(closed.body).toMatchObject({ number: mine.number, state: 'CLOSED', warning: expect.stringContaining('was updated') });
    expect(env.fake.issues.issues.filter((i) => i.title === 'Once')).toHaveLength(1);
  });

  it('reads every comment, and says so when there are more than it reads', async () => {
    const { mine, other, turn } = await setup();
    const url = 'https://github.com/user-attachments/assets/last';
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: 10_000 + i, body: i === n - 1 ? `![shot](${url})` : `c${i}`, by: 'owner', at: '2026-12-01T00:00:00Z' }));
    mine.comments = many(501);
    other.comments = many(5001);
    const { tool } = await turn();
    const whole = (await tool('github_get_issue', { id: String(mine.number), include: 'full' })).body;
    expect(whole.comments).toHaveLength(501);
    expect(whole.attachments.map((a: any) => a.url)).toContain(url);
    expect(whole.warning).toBeUndefined();
    const cut = (await tool('github_get_issue', { id: String(other.number), include: 'full' })).body;
    expect(cut.comments).toHaveLength(5000);
    expect(cut.warning).toContain('Incomplete: only the oldest 5000 comments');
  });

  it('is held to a budget of changes', async () => {
    const { env, mine, turn } = await setup();
    const { tool } = await turn();
    // The host's clock is held, so a slow machine does not refill the budget between calls.
    vi.spyOn(env.stack.host, 'now').mockReturnValue(Date.now());
    const comment = (body: string) => tool('github_comment', { id: String(mine.number), body });
    for (let i = 0; i < ISSUE_WRITES_PER_MINUTE; i++) expect((await comment(`${i}`)).isError).toBe(false);
    expect((await comment('more')).body.error).toContain('too many issue changes');
    expect(mine.comments).toHaveLength(ISSUE_WRITES_PER_MINUTE);
  });
});

describe('a launch that reads only', { timeout: 90_000 }, () => {
  async function readsOnly(said: string, prepare: (s: Awaited<ReturnType<typeof setup>>) => void, automation?: PromptAutomationRef) {
    const s = await setup(automation ? { automation } : {});
    const { tool } = await s.turn();
    prepare(s);
    expect((await tool('github_get_issue', { id: String(s.mine.number) })).body).toMatchObject({ title: 'Login fails' });
    expect((await tool('github_search_issues', { assignee: 'all' })).body.issues).toHaveLength(2);
    for (const [name, args] of WRITE_CALLS(String(s.mine.number))) {
      const out = await tool(name, args);
      expect(out.isError, name).toBe(true);
      expect(out.body.error, name).toContain(said);
    }
    expect(s.wrote()).toEqual([]);
    expect(s.mine).toMatchObject({ state: 'open', comments: [] });
    expect(s.env.refusals().filter((r) => r.includes(said)).length).toBeGreaterThan(0);
    return { ...s, tool };
  }

  it('a taken-over workspace, until the Mac has it back', async () => {
    const s = await readsOnly(TAKEOVER_WAITS, ({ env, m }) => void env.stack.host.machines.update(m.workspaceId, { takenOver: true }));
    s.env.stack.host.machines.update(s.m.workspaceId, { takenOver: false });
    expect((await s.tool('github_comment', { id: String(s.mine.number), body: 'back' })).isError).toBe(false);
  });

  it('a scheduled automation', async () => {
    await readsOnly(AUTOMATION_READS_ONLY, () => {}, { id: 'p1', macPath: null, sealed: false });
  });

  it('a sealed automation', async () => {
    await readsOnly(SEALED_READS_ONLY, () => {}, { id: 'p1', macPath: null, sealed: true });
  });

  it('a trial run', async () => {
    await readsOnly(
      TRIAL_READS_ONLY,
      ({ env, m }) =>
        void promptStore(env.stack.host).setTrialRecord('p1', { trial: { specHash: 'h', approvedAt: 1, state: 'running', at: Date.now(), found: 'not-exercised', why: null }, starts: 0, workspaceId: m.workspaceId }),
      { id: 'p1', macPath: null, sealed: false },
    );
  });
});

describe('a workspace with no repository', { timeout: 90_000 }, () => {
  it('an automation with no project lists none of the tools', async () => {
    const { turn } = await setup({ automation: { id: 'p1', macPath: null, sealed: false }, noProject: true });
    const { agent } = await turn();
    const listed = await agent.tools();
    expect(listed).toContain('ask_user');
    expect(listed.filter((name) => name.startsWith('github_'))).toEqual([]);
    expect(JSON.stringify([agent.spec, agent.wrote])).not.toContain('github_search_issues');
  });
});

describe('an issue attachment', { timeout: 90_000 }, () => {
  const asset = (name: string) => `https://github.com/user-attachments/assets/${name}`;
  const STORE = 'github-production-user-asset-6210df.s3.amazonaws.com';

  it('is downloaded by the host and saved by the agent’s own user in the checkout', async () => {
    const { env, m, turn } = await setup();
    const { files } = env.fake.issues;
    const bytes = Buffer.from([137, 80, 78, 71, 0, 255]);
    files.set('/user-attachments/assets/a1', { bytes: Buffer.alloc(0), type: '', redirectTo: `https://${STORE}/a1?sig=storage-key` });
    files.set(`/_host/${STORE}/a1`, { bytes, type: 'image/png', name: 'shot.png' });
    const { tool } = await turn();
    const first = await tool('github_download_attachment', { url: asset('a1') });
    expect(first.body).toEqual({ name: 'shot.png', path: '.context/attachments/shot.png', bytes: 6, contentType: 'image/png' });
    expect(readFileSync(join(m.dir, 'checkout', first.body.path))).toEqual(bytes);
    expect(readFileSync(join(m.dir, 'checkout', '.context/attachments/.gitignore'), 'utf8')).toContain('*');
    // A name cannot leave the folder, and an existing file is not overwritten.
    expect((await tool('github_download_attachment', { url: asset('a1'), name: '../../shot.png' })).body.path).toBe('.context/attachments/_.._shot.png');
    expect((await tool('github_download_attachment', { url: asset('a1') })).body.path).toBe('.context/attachments/shot-1.png');
    // The token went to github.com and not on to the storage host.
    const seen = env.fake.requests.filter((r) => r.path.includes('a1'));
    expect(seen.find((r) => r.path.startsWith('/user-attachments/'))!.authorization).toMatch(/^token ghs_fake_/);
    for (const r of seen.filter((r) => r.path.startsWith('/_host/'))) expect(r.authorization).toBeNull();
  });

  it('says plainly when GitHub will not give it to the App, and fetches nothing else', async () => {
    const { env, turn } = await setup();
    env.fake.issues.files.set('/user-attachments/assets/hidden', { bytes: Buffer.from('x'), type: 'image/png', private: true });
    env.fake.issues.files.set('/user-attachments/assets/away', { bytes: Buffer.alloc(0), type: '', redirectTo: 'https://example.com/x' });
    const { tool } = await turn();
    const refused = await tool('github_download_attachment', { url: asset('hidden') });
    expect(refused.isError).toBe(true);
    expect(refused.body.error).toContain('nothing was downloaded');
    expect(refused.body.error).toContain('signed-in browser');
    expect((await tool('github_download_attachment', { url: asset('away') })).body.error).toContain('not one of its file hosts');
    for (const url of ['https://example.com/user-attachments/assets/a', 'http://github.com/user-attachments/assets/a', 'https://github.com/owner/other/raw/main/secret']) {
      expect((await tool('github_download_attachment', { url })).isError, url).toBe(true);
    }
    expect(env.fake.requests.some((r) => r.path.includes('secret') || r.path.includes('example.com'))).toBe(false);
  });

  it('is not written through a link that leads out of the checkout', async () => {
    const { env, m, turn } = await setup();
    env.fake.issues.files.set('/user-attachments/assets/a2', { bytes: Buffer.from('x'), type: 'text/plain', name: 'n.txt' });
    const outside = join(m.dir, 'outside');
    mkdirSync(outside);
    mkdirSync(join(m.dir, 'checkout', '.context'), { recursive: true });
    symlinkSync(outside, join(m.dir, 'checkout', '.context', 'attachments'));
    const { tool } = await turn();
    expect((await tool('github_download_attachment', { url: asset('a2') })).body.error).toContain('could not be written');
    expect(existsSync(join(outside, 'n.txt'))).toBe(false);
  });

  it('of another repository is not a sealed run’s to read', async () => {
    const { env, turn } = await setup({ automation: { id: 'p1', macPath: null, sealed: true } });
    env.fake.issues.files.set('/user-attachments/assets/a3', { bytes: Buffer.from('x'), type: 'text/plain' });
    const { tool } = await turn();
    expect((await tool('github_download_attachment', { url: asset('a3') })).body.error).toContain(SEALED_READS_ONLY);
    // No attachment was asked for. (A bare `a3` also turns up in the random setup code's path.)
    expect(env.fake.requests.some((r) => r.path.startsWith('/user-attachments/') || r.path.startsWith('/_host/'))).toBe(false);
  });
});
