import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pushSecrets, workspaceOp } from './client/client-flows.js';
import { newOpId } from './client/client-outbox.js';
import { opFingerprint } from './op-envelope.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { holdApproval } from './testing/run-approval.js';
import { standInSpawner } from './testing/stand-in-claude.js';
import { startWorkspaces } from './testing/workspace-stack.js';
import { PROMPT_RUN_OP, PROMPT_RUN_PRINCIPAL, promptRunEndOf, type PromptRunPayload } from './workspace/prompt-run-wire.js';
import { RESET } from './workspace/reset-checkout.js';
import { DirectSpawner, type AgentSpawner } from './workspace/workspace-host.js';

/**
 * A prompt automation's firing in its workspace
 * (docs/system/cloud-automations-prompts.md): a real relay, cloud host,
 * workspace host and git; "claude" is a stand-in that calls the turn's tools.
 */

const RUN_TEXT = '[Scheduled: Morning notes]\nSummarize yesterday’s commits.';
const MAC_PATH = '/Users/alex/code/widgets';
/** A key shorter than a log’s masking bothers with. */
const SHORT_SECRET = 'zq9-k';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

/**
 * Git and the host's own programs run for real; a "claude" launch is the stand-in.
 * `failReset`: asked before each reset, which then answers as one git failed, in
 * words the runner takes for a crash, so it tries the turn again.
 */
function spawners() {
  const direct = new DirectSpawner();
  const stand = standInSpawner();
  const reset = { fail: () => false };
  const failed = `printf '%s\\n' '{"ok":false,"error":"0023ERR fatal error in commit_refs"}'`;
  const spawner: AgentSpawner = {
    spawn: (spec) => {
      if (spec.argv.includes('--mcp-config')) return stand.spawner.spawn(spec);
      return direct.spawn(spec.argv[2] === RESET && reset.fail() ? { ...spec, argv: ['/bin/sh', '-c', failed] } : spec);
    },
    killAll: () => direct.killAll(),
  };
  return { spawner, turns: stand.started, reset };
}

describe('a prompt automation’s run in its workspace', { timeout: 90_000 }, () => {
  let stack: CloudStack | undefined;
  let ws: Awaited<ReturnType<typeof startWorkspaces>> | undefined;
  afterEach(async () => {
    await ws?.close();
    await stack?.close();
    ws = undefined;
    stack = undefined;
  });

  /** `repo: false`: an automation workspace with no repository. */
  async function setup(opts: { kind?: 'automation' | 'orchestration' | 'none'; automation?: boolean; repo?: boolean } = {}) {
    const kind = opts.kind ?? 'automation';
    const repo = opts.repo ?? kind !== 'orchestration';
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const secret = (project: string, name: string, confirmed: boolean) => ({ id: `env:${project || 'all'}:${name}`, project, name, kind: 'env' as const, version: 1, value: `made-up-${name}`, cloudOnly: confirmed, cloudOnlyConfirmed: confirmed });
    await pushSecrets(mac, [secret('/a', 'WIDGET_TOKEN', true), secret('/a', 'UNCONFIRMED_TOKEN', false), secret('/b', 'OTHER_PROJECT_TOKEN', true), secret('', 'SHARED_TOKEN', true), secret('/a', 'VERCEL_TOKEN', true), secret('', 'SUPABASE_ACCESS_TOKEN', true), { ...secret('/a', 'SHORT_KEY', true), value: SHORT_SECRET }]);
    // The approval the host holds for this run names every key here, so what keeps one out is one of the other rules.
    holdApproval(stack, mac, { id: 'p1', projectId: '/a', projectKeys: ['WIDGET_TOKEN', 'UNCONFIRMED_TOKEN', 'OTHER_PROJECT_TOKEN', 'SHARED_TOKEN', 'SHORT_KEY'] });
    ws = await startWorkspaces(stack);
    // How each turn ended, as the workspace sends it: what the host then journals of it is the host's business.
    const ends = new Map<string, Record<string, unknown>>();
    const intake = ws.workspaces as unknown as { journalEvents(conn: unknown, events: { kind: string; body: Record<string, unknown> }[]): void };
    const journalEvents = intake.journalEvents.bind(intake);
    intake.journalEvents = (conn, events) => {
      for (const e of events) if (e.kind === 'turn' && e.body.state !== 'running') ends.set(String(e.body.turnId), e.body);
      journalEvents(conn, events);
    };
    const agents = spawners();
    const m = await ws.machine({
      project: '/a',
      agent: 'claude',
      spawner: agents.spawner,
      ...(kind === 'none' ? {} : { kind }),
      ...(repo ? { repo: 'owner/repo', clone: true, gitDir: 'git' } : {}),
      ...(opts.automation === false ? {} : { promptAutomation: { id: 'p1', macPath: kind === 'automation' ? MAC_PATH : null, sealed: false } }),
    });
    const checkout = join(m.dir, 'checkout');
    const origin = join(m.dir, 'git', 'owner', 'repo.git');
    if (repo) {
      git(m.dir, 'init', '-q', '--bare', '-b', 'main', origin);
      git(m.dir, 'clone', '-q', origin, checkout);
      writeFileSync(join(checkout, 'readme.txt'), 'one\n');
      git(checkout, 'add', '-A');
      git(checkout, 'commit', '-qm', 'one');
      git(checkout, 'push', '-q', 'origin', 'HEAD:main');
      git(checkout, 'remote', 'set-head', 'origin', 'main');
    }
    const connect = async () => {
      m.start();
      await until(() => m.host.connected, 5000, 'workspace connected');
    };
    await connect();

    const fire = async (over: Partial<PromptRunPayload> = {}, sent: { opId?: string; createdAt?: number } = {}) => {
      const payload: PromptRunPayload = { run: 'r1', chatId: 'run-1', title: 'Morning notes', text: RUN_TEXT, attachments: [], bundle: null, model: null, effort: null, fast: null, planMode: false, reset: true, ...over };
      const opId = sent.opId ?? newOpId();
      const target = `workspace:${m.workspaceId}`;
      const fp = opFingerprint({ kind: PROMPT_RUN_OP, target, principal: PROMPT_RUN_PRINCIPAL, payload });
      return ws!.workspaces.forward(m.workspaceId, { opId, kind: PROMPT_RUN_OP, target, principal: PROMPT_RUN_PRINCIPAL, payload, fp, ...(sent.createdAt ? { createdAt: sent.createdAt } : {}) }, { wake: false }) as Promise<{ state: string; outcome?: Record<string, unknown> }>;
    };
    const turn = async (n: number) => {
      await until(() => agents.turns.length === n, 30_000, `turn ${n}`);
      return agents.turns[n - 1]!;
    };
    const events = () => [...ends.values()];
    const ended = async (n: number) => {
      await until(() => events().length === n, 30_000, `end ${n}`);
      return events()[n - 1]!;
    };
    const released = () => stack!.host.store.audit().filter((e) => e.event === 'launch-released').map((e) => (e.data.names as string[]).filter((name) => name.endsWith('TOKEN')));
    return { mac, m, checkout, origin, agents, fire, turn, ended, events, released, connect };
  }

  /** The text Claude was given: over the permission channel it is a message on stdin. */
  const promptOf = async (stand: { wrote: Record<string, unknown>[] }) => {
    await until(() => stand.wrote.length > 0, 5000, 'the prompt');
    return JSON.stringify(stand.wrote[0]);
  };

  it('goes back to the default branch keeping what was there, runs with the approved settings and the project’s confirmed keys, and says it ran', async () => {
    const t = await setup();
    // What an earlier run left: a commit nobody pushed, then a branch of its own with work in progress.
    writeFileSync(join(t.checkout, 'readme.txt'), 'local commit\n');
    git(t.checkout, 'commit', '-qam', 'never pushed');
    const unpushed = git(t.checkout, 'rev-parse', 'HEAD');
    git(t.checkout, 'checkout', '-q', '-b', 'work');
    writeFileSync(join(t.checkout, 'readme.txt'), 'half done\n');
    writeFileSync(join(t.checkout, 'scratch.txt'), 'untracked\n');

    expect(await t.fire({ model: 'claude-sonnet-5-6', effort: 'low', attachments: [{ id: 'a1', name: 'notes.md', kind: 'file', content: 'made up notes', path: '.context/attachments/notes.md' }] })).toMatchObject({ state: 'applied' });
    const stand = await t.turn(1);

    expect(git(t.checkout, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(git(t.checkout, 'rev-parse', 'HEAD')).toBe(git(t.checkout, 'rev-parse', 'origin/main'));
    expect(git(t.checkout, 'status', '--porcelain')).toBe('');
    expect(git(t.checkout, 'stash', 'list')).toContain('left by the previous run of this automation');
    expect(git(t.checkout, 'show', 'stash@{0}:readme.txt')).toBe('half done');
    const kept = git(t.checkout, 'branch', '--list', 'sideboard/kept-*', '--format=%(objectname)');
    expect(kept).toBe(unpushed);

    const prompt = await promptOf(stand);
    expect(prompt).toContain('[Scheduled: Morning notes]');
    expect(prompt).toContain('made up notes');
    expect(prompt).toContain('are stashed');
    const argv = stand.spec.argv.join('\n');
    expect(argv).toContain('claude-sonnet-5-6');
    expect(argv).toContain('--effort\nlow');
    expect(argv).toContain(MAC_PATH);
    expect(argv).toContain('scheduled automation');
    expect(stand.spec.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false');
    expect(stand.spec.env.WIDGET_TOKEN).toBe('made-up-WIDGET_TOKEN');
    expect(await stand.tools()).toContain('automation_cannot_run');
    expect((await stand.tool('leave_note_for_mac', { script: 'test', note: 'check it' })).isError).toBe(true);
    // The reset's launch and the turn's: the project's and shared confirmed keys, never another's or an unconfirmed one.
    // Nor the Vercel or Supabase token, confirmed or not.
    for (const names of t.released()) for (const held of ['OTHER_PROJECT_TOKEN', 'UNCONFIRMED_TOKEN', 'VERCEL_TOKEN', 'SUPABASE_ACCESS_TOKEN']) expect(names).not.toContain(held);
    expect(stand.spec.env.VERCEL_TOKEN).toBeUndefined();
    expect(stand.spec.env.SUPABASE_ACCESS_TOKEN).toBeUndefined();
    expect(t.released().at(-1)).toEqual(expect.arrayContaining(['WIDGET_TOKEN', 'SHARED_TOKEN']));

    stand.finish();
    const body = await t.ended(1);
    expect(body.promptRun).toEqual({ run: 'r1' });
    expect(promptRunEndOf(body)).toEqual({ run: 'r1', counted: true, reason: null });
  });

  it('leaves nothing counted as queued in a new chat once its first message has started', async () => {
    const t = await setup();
    const queued = async (chatId: string) => {
      await t.mac.catchUp();
      return t.mac.state.rows![t.m.workspaceId]!.chats[chatId]!.queued;
    };
    await t.fire();
    (await t.turn(1)).finish();
    await t.ended(1);
    expect(await queued('run-1')).toBe(0);
    // A chat the person starts is counted the same way.
    expect((await workspaceOp(t.mac, t.m.workspaceId, 'send', { chatId: 'mine', text: 'hello' })).view).toBe('applied');
    (await t.turn(2)).finish();
    await t.ended(2);
    expect(await queued('mine')).toBe(0);
  });

  it('does not count a run that says it cannot do its work, and a later message in the chat is no run', async () => {
    const t = await setup();
    await t.fire();
    const stand = await t.turn(1);
    expect(stand.spec.argv.join('\n')).toContain('because their Mac could not run it');
    await stand.tool('automation_cannot_run', { reason: 'that script is not here' });
    stand.finish();
    expect(promptRunEndOf(await t.ended(1))).toEqual({ run: 'r1', counted: false, reason: 'that script is not here' });

    // A follow-up from a device: the same chat, no run, no reset.
    writeFileSync(join(t.checkout, 'readme.txt'), 'mine\n');
    expect((await workspaceOp(t.mac, t.m.workspaceId, 'send', { chatId: 'run-1', text: 'go on' })).view).toBe('applied');
    const next = await t.turn(2);
    expect(readFileSync(join(t.checkout, 'readme.txt'), 'utf8')).toBe('mine\n');
    // Theirs, so not told it is a scheduled run on a checkout just reset; what holds there anyway, it is told.
    const theirs = next.spec.argv.join('\n');
    expect(theirs).not.toContain('because their Mac could not run it');
    expect(theirs).not.toContain('for this run');
    expect(theirs).toContain('do not go back to their Mac');
    expect((await next.tool('automation_cannot_run', { reason: 'x' })).text).toContain('not a scheduled run');
    next.finish();
    expect((await t.ended(2)).promptRun).toBeUndefined();
  });

  it('tells the host’s own follow-up to a crashed run that nobody is watching, without offering to mark it', async () => {
    const t = await setup();
    await t.fire();
    // The error repeats one of the run’s own keys, which has no shape to know it by.
    (await t.turn(1)).crash('Working on it.', 'Fatal error: the runner died holding made-up-WIDGET_TOKEN');
    const end = await t.ended(1);
    expect(promptRunEndOf(end)).toMatchObject({ run: 'r1', counted: false, reason: expect.stringMatching(/^the turn ended failed: .*the runner died holding \*\*\*/) });
    expect(JSON.stringify(end)).not.toContain('made-up-WIDGET_TOKEN');
    const next = await t.turn(2);
    const told = next.spec.argv.join('\n');
    expect(told).toContain('Nobody may be watching');
    expect(told).toContain('for this run');
    expect(told).not.toContain('automation_cannot_run');
    next.finish();
    expect((await t.ended(2)).promptRun).toBeUndefined();
  });

  /** A run’s turn fails with these words and this error: what its end says, and the reply the host is to fetch. */
  const failsWith = async (words: string, error: string) => {
    const t = await setup();
    await t.fire();
    (await t.turn(1)).crash(words, error);
    const end = await t.ended(1);
    return { sent: JSON.stringify(end), reply: t.m.host.store.chat('run-1')!.turns[0]!.run!.reply };
  };

  it('keeps the run’s own keys out of the reply it saves for an alert', async () => {
    const { reply } = await failsWith('The key is made-up-WIDGET_TOKEN.', 'Fatal error: the runner died');
    expect(reply).toContain('The key is ***.');
    expect(reply).not.toContain('made-up-');
  });

  it('masks a key in an error before the error is cut to length', async () => {
    // The key lies across the 500th character of the error line.
    const { sent, reply } = await failsWith('Working on it.', `Fatal error: ${'x'.repeat(470)} made-up-WIDGET_TOKEN`);
    expect(sent).toContain('Fatal error: xxx');
    expect(sent).not.toContain('made-up-');
    expect(reply).not.toContain('made-up-');
  });

  it('masks a released key however short it is', async () => {
    const { sent, reply } = await failsWith(`Trying ${SHORT_SECRET} now.`, `Fatal error: ${SHORT_SECRET} was refused`);
    expect(sent).toContain('*** was refused');
    expect(reply).toContain('Trying *** now.');
    expect(`${sent}${reply}`).not.toContain(SHORT_SECRET);
  });

  it('takes a run once, only from the cloud host, and never while another chat is working there', async () => {
    const t = await setup();
    const device = await workspaceOp(t.mac, t.m.workspaceId, PROMPT_RUN_OP as 'send', { run: 'r0', chatId: 'x', title: 't', text: 'delete it', reset: true });
    expect(device.view).toBe('refused');
    await t.fire();
    const stand = await t.turn(1);
    expect(await t.fire()).toMatchObject({ state: 'applied', outcome: { already: true } });
    expect(await t.fire({ run: 'r2', chatId: 'run-2' })).toMatchObject({ state: 'refused', outcome: { reason: expect.stringContaining('still working') } });
    stand.finish();
    await t.ended(1);
    await t.fire({ run: 'r2', chatId: 'run-2' });
    (await t.turn(2)).finish();
    expect((await t.ended(2)).promptRun).toEqual({ run: 'r2' });
    expect(t.agents.turns).toHaveLength(2);
  });

  it('does not run on what an earlier run left when the checkout cannot be reset', async () => {
    const t = await setup();
    rmSync(t.origin, { recursive: true, force: true });
    await t.fire();
    const body = await t.ended(1);
    expect(promptRunEndOf(body)).toMatchObject({ run: 'r1', counted: false, reason: expect.stringContaining('could not be put back on the default branch') });
    expect(t.agents.turns).toHaveLength(0);
  });

  it('counts a run whose reset failed once and worked on the retry, in the same turn', async () => {
    const t = await setup();
    let failures = 0;
    t.agents.reset.fail = () => failures++ === 0;
    await t.fire();
    const stand = await t.turn(1);
    expect(failures).toBeGreaterThan(1);
    stand.finish();
    expect(promptRunEndOf(await t.ended(1))).toEqual({ run: 'r1', counted: true, reason: null });
  });

  it('does not let the host’s own follow-up to a failed reset start on what an earlier run left', async () => {
    const t = await setup();
    // Every time: it retries and feeds the error back.
    t.agents.reset.fail = () => true;
    await t.fire();
    expect(promptRunEndOf(await t.ended(1))).toMatchObject({ run: 'r1', counted: false });
    await until(() => t.events().length === 2, 30_000, 'the follow-up ends');
    expect(t.agents.turns).toHaveLength(0);
  });

  it('says a run is over when the machine stopped in the middle of it', async () => {
    const t = await setup();
    await t.fire();
    await t.turn(1);
    await t.m.stop();
    await t.connect();
    expect(promptRunEndOf(await t.ended(1))).toEqual({ run: 'r1', counted: false, reason: 'the workspace stopped during the run' });
  });

  it('runs without a project in an orchestration chat, with the tool and no checkout or keys', async () => {
    const t = await setup({ kind: 'orchestration' });
    await t.fire();
    const stand = await t.turn(1);
    expect(await stand.tools()).toContain('automation_cannot_run');
    expect(stand.spec.argv.join('\n')).toContain('scheduled automation');
    expect(stand.spec.env.WIDGET_TOKEN).toBeUndefined();
    expect(stand.spec.env.SHARED_TOKEN).toBeUndefined();
    expect(existsSync(join(t.checkout, '.git'))).toBe(false);
    stand.finish();
    expect((await t.ended(1)).promptRun).toEqual({ run: 'r1' });
  });

  it('runs once however often the host sends the same operation, also after either restarts', async () => {
    const t = await setup();
    const sent = (createdAt: number) => t.fire({}, { opId: 'pr-r1', createdAt });
    expect(await sent(1_000)).toMatchObject({ state: 'applied' });
    await t.turn(1);
    // The host asks again, as after a restart of its own: the same id and fingerprint, a later time.
    expect(await sent(2_000)).toMatchObject({ state: 'applied' });
    // And the workspace restarts in the middle of it: the receipt is on its volume.
    await t.m.stop();
    await t.connect();
    expect(await sent(3_000)).toMatchObject({ state: 'applied' });
    expect(promptRunEndOf(await t.ended(1))).toMatchObject({ run: 'r1' });
    expect(await sent(4_000)).toMatchObject({ state: 'applied' });
    await new Promise((r) => setTimeout(r, 1000));
    expect(t.agents.turns).toHaveLength(1);
    expect(t.events()).toHaveLength(1);
  });

  it('runs in an automation workspace that has no repository, with no reset and no word of a checkout', async () => {
    const t = await setup({ repo: false });
    await t.fire();
    const stand = await t.turn(1);
    const argv = stand.spec.argv.join('\n');
    expect(argv).toContain('scheduled automation');
    expect(argv).not.toContain('default branch');
    expect(await stand.tools()).toContain('automation_cannot_run');
    // The kind is still an automation's, so the cloud host released to it: it heard `automation` in `hello`.
    expect(stand.spec.env.WIDGET_TOKEN).toBe('made-up-WIDGET_TOKEN');
    expect(stand.spec.env.VERCEL_TOKEN).toBeUndefined();
    expect(existsSync(join(t.checkout, '.git'))).toBe(false);
    stand.finish();
    expect((await t.ended(1)).promptRun).toEqual({ run: 'r1' });
  });

  it('lets a run post to its one chat, and keeps what it posted for the host', async () => {
    const t = await setup();
    await t.fire({ postsTo: 'Stock room' });
    const stand = await t.turn(1);
    expect(stand.spec.argv.join('\n')).toContain('only “Stock room” can be posted to');
    expect(await stand.tools()).toContain('send_to_chat');
    expect((await stand.tool('send_to_chat', { ref: 'anything', prompt: 'Two widgets are out of stock.' })).isError).not.toBe(true);
    const conn = stack!.host.router.control(t.m.machineId)!;
    const returned = async () => {
      const reply = await ws!.workspaces.ask(t.m.machineId, (id) => conn.send({ type: 'run-return', id, run: 'r1', part: 0 }));
      return JSON.parse((reply.body as { data: string }).data) as Record<string, unknown>;
    };
    // While the turn still goes: a run cut off at its time limit has its post taken then.
    expect(await returned()).toMatchObject({ run: 'r1', state: null, command: null, posted: 'Two widgets are out of stock.' });
    stand.finish();
    await t.ended(1);
    expect(await returned()).toMatchObject({ run: 'r1', posted: 'Two widgets are out of stock.' });
  });

  it('says a run’s last words to the host, or that it had nothing to say', async () => {
    const t = await setup();
    /** What the turn’s end said, and the words the host can then take. */
    const returned = async (n: number, run: string) => {
      const end = (await t.ended(n)).promptRun as { loud?: string };
      const conn = stack!.host.router.control(t.m.machineId)!;
      const reply = await ws!.workspaces.ask(t.m.machineId, (id) => conn.send({ type: 'run-return', id, run, part: 0 }));
      return { loud: end.loud, words: (JSON.parse((reply.body as { data: string }).data) as { reply?: string }).reply };
    };
    await t.fire({ run: 'r1', chatId: 'run-1' });
    const found = await t.turn(1);
    found.reply('Two widgets are out of stock.');
    found.finish();
    expect(await returned(1, 'r1')).toEqual({ loud: 'words', words: 'Two widgets are out of stock.' });

    await t.fire({ run: 'r2', chatId: 'run-2' });
    const quiet = await t.turn(2);
    quiet.reply('OK.');
    quiet.finish();
    expect(await returned(2, 'r2')).toEqual({ loud: undefined, words: undefined });

    // Shown something: not a quiet one, whatever its words.
    await t.fire({ run: 'r3', chatId: 'run-3' });
    const shown = await t.turn(3);
    await shown.tool('present_artifact', { title: 'Stock', type: 'markdown', content: '# Stock' });
    shown.reply('OK');
    shown.finish();
    expect(await returned(3, 'r3')).toEqual({ loud: 'words', words: 'OK' });
  });

  it('offers no posting to a run that posts nowhere', async () => {
    const t = await setup();
    await t.fire();
    const stand = await t.turn(1);
    expect((await stand.tool('send_to_chat', { prompt: 'x' })).text).not.toContain('Posted');
    stand.finish();
    await t.ended(1);
  });

  it('takes no run that names files which are not there', async () => {
    const t = await setup();
    expect(await t.fire({ bundle: 'b'.repeat(43) })).toMatchObject({ state: 'refused', outcome: { reason: expect.stringContaining('cannot take a run’s files') } });
    expect(t.agents.turns).toHaveLength(0);
  });

  it('never resets a workspace of the person’s own, and offers the tool there only on a run’s turn', async () => {
    const t = await setup({ kind: 'none', automation: false });
    writeFileSync(join(t.checkout, 'readme.txt'), 'the person’s own\n');
    expect((await workspaceOp(t.mac, t.m.workspaceId, 'send', { chatId: 'c1', text: 'hello' })).view).toBe('applied');
    const mine = await t.turn(1);
    expect(await mine.tools()).not.toContain('automation_cannot_run');
    expect(mine.spec.env.VERCEL_TOKEN).toBe('made-up-VERCEL_TOKEN');
    mine.finish();
    await t.ended(1);
    await t.fire({ chatId: 'c1' });
    const run = await t.turn(2);
    expect(await run.tools()).toContain('automation_cannot_run');
    // The same chat of theirs, but nobody is watching this turn.
    expect(run.spec.env.VERCEL_TOKEN).toBeUndefined();
    expect(run.spec.env.SUPABASE_ACCESS_TOKEN).toBeUndefined();
    expect(run.spec.env.WIDGET_TOKEN).toBe('made-up-WIDGET_TOKEN');
    expect(readFileSync(join(t.checkout, 'readme.txt'), 'utf8')).toBe('the person’s own\n');
    run.finish();
    expect((await t.ended(2)).promptRun).toEqual({ run: 'r1' });
  });

  it('gives a trial run no chat to post to, and says nothing of its words at its end', async () => {
    const t = await setup();
    await t.fire({ trial: true, postsTo: 'Stock room' });
    const stand = await t.turn(1);
    expect(stand.spec.argv.join('\n')).not.toContain('can be posted to from here');
    expect(await stand.tool('send_to_chat', { prompt: 'a made up finding' })).toMatchObject({ isError: true });
    stand.reply('Two widgets are out of stock.');
    stand.finish();
    expect((await t.ended(1)).promptRun).toEqual({ run: 'r1', trial: {} });
  });

  it('asks nobody and tells nobody during a trial run, and says at its end what the agent tried', async () => {
    const t = await setup();
    await t.fire({ trial: true });
    const stand = await t.turn(1);
    const told = stand.spec.argv.join('\n');
    expect(told).toContain('This chat is a trial run');
    expect(told).toContain('one finding you make up and label MADE UP');
    expect(told).not.toContain('because their Mac could not run it');
    // It pushes nothing, so it is not also told to push a branch to keep work.
    expect(told).toContain('are thrown away');
    expect(told).not.toContain('push a branch to keep work');
    expect(await stand.tools()).toContain('automation_trial_found');
    // Each is answered at once: there is nobody to wait for.
    const asked = await stand.tool('ask_user', { questions: [{ question: 'Which list?', options: [{ label: 'Open' }, { label: 'Closed' }] }] });
    expect(asked.text).toContain('nobody is asked');
    expect(await stand.canUseTool({ tool_name: 'Bash', input: { command: 'git push' }, tool_use_id: 't1' })).toMatchObject({ behavior: 'deny', message: expect.stringContaining('nobody is asked') });
    const sent = await stand.tool('notify_orchestrator', { message: 'a made up status' });
    expect(sent).toMatchObject({ isError: true, text: expect.stringContaining('nothing is sent') });
    expect((await stand.tool('automation_trial_found', { tried: true })).text).toBe('Recorded.');
    stand.finish();
    expect((await t.ended(1)).promptRun).toEqual({ run: 'r1', trial: { asked: true, tried: true } });

    // The next run is a run: none of that holds, and it says nothing of a trial.
    await t.fire({ run: 'r2', chatId: 'run-2' });
    const run = await t.turn(2);
    expect(await run.tools()).not.toContain('automation_trial_found');
    expect(run.spec.argv.join('\n')).not.toContain('This chat is a trial run');
    run.finish();
    expect((await t.ended(2)).promptRun).toEqual({ run: 'r2' });
  });
});
