import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claudeProjectDirName } from '../mirror/session-files.js';
import { resumeSession, workspaceOp } from './client/client-flows.js';
import { MemoryClientStore } from './client/client-state.js';
import { mirrorState } from './host/host-mirror-ops.js';
import { CONTINUE_PROMPT, hostTakeover } from './host/host-takeover.js';
import type { LeadRecord } from './host/host-lead.js';
import { leadOf } from './host/host-lead-wiring.js';
import { monthStart } from './host/host-pool.js';
import { LEAD_TIMES } from './lead/wire.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { agentMessage, mirrorMac, userMessage } from './testing/mirror-mac.js';
import { startPool } from './testing/pool-stack.js';
import { applyWorkspaceEntry, type CloudRow } from './workspace-rows.js';
import type { CloudChats } from './workspace/cloud-chats.js';

/**
 * F11, a takeover end to end (docs/system/self-hosted-cloud.md §25.3): the
 * Mac's mirror uploads a workspace with a running turn, and the cloud host
 * makes a workspace on it that has the files and session, and goes on. Real
 * git, relay, host and workspace host; a fake Fly; a stand-in agent.
 */

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const APPLY = [process.execPath, '--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, fileURLToPath(new URL('./testing/handoff-apply-main.ts', import.meta.url))];

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** The Mac's git identity, in a global config of the test's own: the computer's is not read. */
const PERSON = '[user]\n\tname = Mac Person\n\temail = person@example.invalid\n';

/** A commit in the cloud copy as an agent there makes one: nothing supplies who. */
function cloudCommit(volume: string): string {
  const env = { PATH: process.env.PATH ?? '', HOME: join(volume, 'home'), GIT_CONFIG_NOSYSTEM: '1' };
  const run = (...args: string[]) => execFileSync('git', args, { cwd: join(volume, 'checkout'), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  run('commit', '-q', '--allow-empty', '-m', 'from the cloud');
  return run('log', '-1', '--format=%an <%ae> / %cn <%ce>');
}

const progress = (made: (target: string) => void = () => {}) => ({ made, sent: () => {} });

describe('F11: a takeover', { timeout: 120_000 }, () => {
  let stack: CloudStack;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
    vi.unstubAllEnvs();
  });

  async function setup(limits: { maxRunning?: number; maxMachines?: number; maxCreatesPerHour?: number } = {}, globalConfig = PERSON, now?: () => number) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'lead-takeover-')));
    closers.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    writeFileSync(join(root, 'gitconfig'), globalConfig);
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'gitconfig'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    // GitHub: a bare repo with one commit on main.
    const hub = join(root, 'hub', 'owner', 'repo.git');
    mkdirSync(hub, { recursive: true });
    git(hub, 'init', '-q', '--bare', '-b', 'main');

    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const env = mirrorMac(() => mac, { repoSlug: () => 'owner/repo' });
    closers.push(() => env.close(), () => mac.close());

    const repo = env.project('app');
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'kept.txt'), 'one\n');
    writeFileSync(join(repo, '.gitignore'), '.env\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'first');
    git(repo, 'remote', 'add', 'origin', hub);
    git(repo, 'push', '-q', 'origin', 'main');

    // The workspace: its own checkout, a commit GitHub lacks, a staged file and an edit.
    const checkout = join(env.dir, 'worktrees', 'feature');
    git(repo, 'worktree', 'add', '-q', '-b', 'feature', checkout);
    writeFileSync(join(checkout, 'committed.txt'), 'not pushed\n');
    git(checkout, 'add', 'committed.txt');
    git(checkout, 'commit', '-q', '-m', 'unpushed');
    writeFileSync(join(checkout, 'staged.txt'), 'staged\n');
    git(checkout, 'add', 'staged.txt');
    writeFileSync(join(checkout, 'kept.txt'), 'one\ntwo\n');
    writeFileSync(join(checkout, 'new.txt'), 'untracked\n');
    writeFileSync(join(checkout, '.env'), 'LOCAL_URL=http://example.test\n');

    const chat = env.chat(repo, { title: 'Fix it', worktreePath: checkout, branchName: 'feature', status: 'running', sessionId: SESSION });
    env.say(chat, userMessage('fix the thing'), agentMessage('Working on it.'));
    const sessionDir = join(env.dir, 'claude', 'projects', claudeProjectDirName(realpathSync(checkout)));
    mkdirSync(sessionDir, { recursive: true });
    const session = `${JSON.stringify({ type: 'user', sessionId: SESSION, message: { role: 'user', content: 'fix the thing' } })}\n`;
    writeFileSync(join(sessionDir, `${SESSION}.jsonl`), session);

    const startAgain = () => startPool(stack, { limits, gitBase: `file://${join(root, 'hub')}/`, handoffArgv: APPLY, ...(now ? { now } : {}) });
    const pool = await startAgain();
    closers.push(() => pool.close());
    const takeover = hostTakeover(stack.host);
    const workspaceId = () => mirrorState(stack.host).mirror.directory().workspaces[0]!.id;
    const record = (): LeadRecord => ({ epoch: 2, leader: 'cloud', armed: false, running: [chat.id] });
    /** The cloud host stops and starts again on the same data: its pool is new, its ledger and line are what was saved. */
    const restart = async () => {
      await closers.pop()!();
      await stack.startHost();
      // It runs nothing until one of the person's devices attests: the Mac, for a moment, saying nothing of the work.
      const back = stack.client({ store: new MemoryClientStore(mac.state) });
      await back.connect();
      await back.openSession();
      await resumeSession(back);
      back.close();
      expect(stack.host.hostState).toBe('serving');
      const next = await startAgain();
      closers.push(() => next.close());
      return next;
    };
    return { mac, env, repo, hub, checkout, chat, session, pool, takeover, workspaceId, record, restart };
  }

  it('gives a new cloud workspace the unpushed commit, the files and the session, and goes on once', async () => {
    const t = await setup();
    // A file in the Mac's composer that was never sent.
    const unsent = { id: 'a1', name: 'draft-notes.md', kind: 'file' as const, content: 'made up draft', path: '.context/attachments/draft-notes.md' };
    t.chat.attachments = [unsent];
    t.env.touch(t.chat);
    await t.env.pass();
    expect(t.env.mirror.status().error).toBeNull();
    expect(t.takeover.blocker(t.workspaceId(), [t.chat.id], 0)).toBeNull();

    await t.takeover.take(t.workspaceId(), t.record(), progress());
    const [row] = stack.host.machines.all();
    expect(row).toMatchObject({ repo: 'owner/repo', branch: 'feature', takenOver: true, harness: 'claude' });

    const volume = t.pool.volumeFor(row!.workspaceId)!;
    const cloud = join(volume, 'checkout');
    expect(git(cloud, 'branch', '--show-current')).toBe('feature');
    expect(git(cloud, 'rev-parse', 'HEAD')).toBe(git(t.checkout, 'rev-parse', 'HEAD'));
    expect(git(cloud, 'status', '--porcelain')).toBe(git(t.checkout, 'status', '--porcelain'));
    expect(readFileSync(join(cloud, 'kept.txt'), 'utf8')).toBe('one\ntwo\n');
    expect(readFileSync(join(cloud, 'new.txt'), 'utf8')).toBe('untracked\n');
    const sessions = join(volume, 'home', '.claude', 'projects', claudeProjectDirName(realpathSync(cloud)));
    expect(readFileSync(join(sessions, `${SESSION}.jsonl`), 'utf8')).toBe(t.session);

    const host = t.pool.hostFor(row!.workspaceId)!;
    await until(() => host.store.chat(t.chat.id)?.turns.some((turn) => turn.state === 'done') === true, 20_000, 'the cloud turn');
    const said = () => stack.host.machines.all().length === 1 && host.store.messages(t.chat.id).filter((m) => m.role === 'user').map((m) => m.text);
    expect(said()).toEqual(['fix the thing', CONTINUE_PROMPT]);
    // Neither the takeover's message nor one from a device takes the unsent file; it stays in the composer, to go home with the chat.
    expect((await workspaceOp(t.mac, row!.workspaceId, 'send', { chatId: t.chat.id, text: 'and then?' })).view).toBe('applied');
    await until(() => host.store.chat(t.chat.id)?.turns.filter((turn) => turn.state === 'done').length === 2, 20_000, 'the device’s turn');
    expect(host.store.messages(t.chat.id).filter((m) => m.role === 'user').map((m) => [m.text, m.attachments])).toEqual([['fix the thing', undefined], [CONTINUE_PROMPT, undefined], ['and then?', undefined]]);
    const cloudChats = (host as unknown as { chats: CloudChats }).chats;
    expect(cloudChats.exportChat(t.chat.id)!.record.fields.attachments).toEqual([expect.objectContaining({ id: 'a1', content: 'made up draft' })]);
    // The workspace's env files came with its launch: a linked worktree's, which is what most workspaces are.
    expect(readFileSync(join(cloud, '.env'), 'utf8')).toBe('LOCAL_URL=http://example.test\n');

    // Again, as after a lost answer or a restart of the cloud host: nothing is repeated.
    writeFileSync(join(cloud, 'kept.txt'), 'the cloud’s own work\n');
    await t.takeover.take(t.workspaceId(), t.record(), progress());
    expect(said()).toEqual(['fix the thing', CONTINUE_PROMPT, 'and then?']);
    expect(readFileSync(join(cloud, 'kept.txt'), 'utf8')).toBe('the cloud’s own work\n');
  });

  it('does not copy, and does not take over, a change that adds a token', async () => {
    const t = await setup();
    const token = `ghp_${'c4n4ry'.repeat(6)}`;
    writeFileSync(join(t.checkout, 'notes.txt'), `the token is ${token}\n`);
    await t.env.pass();
    expect(t.takeover.blocker(t.workspaceId(), [t.chat.id], 0)).toBe('a changed file holds a GitHub, Fly or Sprites token');
    expect(mirrorState(stack.host).mirror.filesSet(t.workspaceId())).toBeNull();
    expect(JSON.stringify(t.env.sent)).not.toContain(token);
    expect(existsSync(join(t.checkout, 'notes.txt'))).toBe(true);
  });

  it('says there is no room before the Mac is told the cloud could continue', async () => {
    const t = await setup({ maxRunning: 1 });
    await t.env.pass();
    // Others that will want the room first count against it.
    expect(t.takeover.blocker(t.workspaceId(), [t.chat.id], 1)).toBe('1 cloud workspace is ahead in line');
    const other = await t.pool.pool.create('other', { project: '/p/other', repo: 'owner/repo', branch: 'main', title: 'Other', harness: 'claude' });
    expect(other.state).toBe('applied');
    expect(t.takeover.blocker(t.workspaceId(), [t.chat.id], 0)).toBe('1 cloud workspaces are already running');
    // Asking reserved nothing and made nothing.
    expect(stack.host.machines.all()).toHaveLength(1);
  });

  it('queues for a slot, takes over when one frees, and never past the pool’s limit or budget', async () => {
    const t = await setup({ maxRunning: 1 });
    await t.env.pass();
    const other = await t.pool.pool.create('other', { project: '/p/other', repo: 'owner/repo', branch: 'main', title: 'Other', harness: 'claude' });
    expect(other.state).toBe('applied');
    const lead = leadOf(stack.host);
    const id = t.workspaceId();
    let seq = 0;
    const beat = () => lead.hear({ type: 'lead-beat', boot: 'b', seq: ++seq, workspaces: [{ id, running: [t.chat.id], armed: 1 }] })![0]!;
    expect(beat()).toMatchObject({ leader: 'mac', armable: false, queued: true, why: '1 cloud workspaces are already running' });
    lead.tick(LEAD_TIMES.takeoverAfterMs, true);
    expect(lead.leaderOf(id)).toBe('mac');
    expect(stack.host.machines.all()).toHaveLength(1);

    // The slot frees while the month's budget is spent: it waits on.
    await t.pool.pool.stop(String(other.outcome.workspaceId), 'its turn ended');
    t.pool.pool.budgetStopped = monthStart(t.pool.pool.now());
    lead.tick(1000, true);
    expect(lead.leaderOf(id)).toBe('mac');
    t.pool.pool.budgetStopped = null;
    lead.tick(1000, true);
    expect(lead.leaderOf(id)).toBe('cloud');
    await until(() => !lead.busy(id), 60_000, 'the takeover');
    expect(lead.record(id)).toMatchObject({ continued: true });
    expect(t.pool.pool.runningIds().size).toBe(1);
  });

  /** A second workspace with a turn going, copied to the cloud with the first. */
  async function withSecond(t: Awaited<ReturnType<typeof setup>>) {
    const checkout = join(t.env.dir, 'worktrees', 'second');
    git(t.repo, 'worktree', 'add', '-q', '-b', 'second', checkout);
    const session = '1f8fad5b-d9cb-469f-a165-70867728950e';
    const chat = t.env.chat(t.repo, { title: 'Second', worktreePath: checkout, branchName: 'second', status: 'running', sessionId: session });
    t.env.say(chat, userMessage('and this'), agentMessage('On it.'));
    const sessionDir = join(t.env.dir, 'claude', 'projects', claudeProjectDirName(realpathSync(checkout)));
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, `${session}.jsonl`), `${JSON.stringify({ type: 'user', sessionId: session, message: { role: 'user', content: 'and this' } })}\n`);
    await t.env.pass();
    const idOf = (chatId: string) => mirrorState(stack.host).mirror.directory().workspaces.find((w) => w.chats.some((c) => c.chatId === chatId))!.id;
    const [first, second] = [idOf(t.chat.id), idOf(chat.id)];
    const lead = leadOf(stack.host);
    /** The Mac's beat: both turns running, and both fenced. */
    const beat = () => lead.hear({ type: 'lead-beat', boot: 'b', seq: 1, workspaces: [{ id: first, running: [t.chat.id], armed: 1 }, { id: second, running: [chat.id], armed: 1 }] })!;
    return { chat, first, second, lead, beat };
  }

  /** The cloud workspace an earlier takeover made, stopped since: given back to the Mac, or kept for the work in it. */
  async function takenBefore(t: Awaited<ReturnType<typeof setup>>, workspaceId: string, chatId: string, left: 'returned' | 'kept' = 'returned') {
    let made = '';
    // A number the lead does not reach here, so nothing it sends later is taken for a repeat.
    await t.takeover.take(workspaceId, { ...t.record(), epoch: 10, running: [chatId] }, progress((id) => (made = id)));
    await until(() => t.pool.hostFor(made)!.store.chat(chatId)?.turns.some((turn) => turn.state === 'done') === true, 20_000, 'the cloud turn');
    t.takeover.release!(made);
    await until(() => stack.host.store.audit().some((e) => e.event === 'machine-stopped' && e.data.workspace === made), 10_000, 'stopped');
    if (left === 'kept') stack.host.machines.update(made, { returned: undefined, kept: stack.host.now() });
    return made;
  }

  /** Workspaces of other work, running in the cloud. */
  async function busyWith(t: Awaited<ReturnType<typeof setup>>, ...names: string[]) {
    const ids: string[] = [];
    for (const name of names) {
      const other = await t.pool.pool.create(name, { project: `/p/${name}`, repo: 'owner/repo', branch: 'main', title: name, harness: 'claude' });
      expect(other.state).toBe('applied');
      ids.push(String(other.outcome.workspaceId));
    }
    return async () => {
      for (const id of ids) await t.pool.pool.stop(id, 'its turn ended');
    };
  }

  // Against the hourly create limit, a restart ahead in line counts for nothing; against the machine limit, so does one whose machine is counted already.
  it.each([
    ['hourly create limit', 'returned', { maxRunning: 2, maxCreatesPerHour: 4 }],
    ['machine limit', 'kept', { maxRunning: 2, maxMachines: 4 }],
  ] as const)('does not count a restart ahead in line against the %s', async (_name, left, limits) => {
    const t = await setup(limits);
    const s = await withSecond(t);
    const made = await takenBefore(t, s.first, t.chat.id, left);
    const free = await busyWith(t, 'one', 'two');

    expect(s.beat()).toMatchObject([
      { id: s.first, queued: true, why: '2 cloud workspaces are already running' },
      { id: s.second, queued: true, why: '2 cloud workspaces are running and 1 more is ahead in line' },
    ]);

    await free();
    s.lead.tick(LEAD_TIMES.takeoverAfterMs, true);
    expect([s.lead.leaderOf(s.first), s.lead.leaderOf(s.second)]).toEqual(['cloud', 'cloud']);
    await until(() => !s.lead.busy(s.first) && !s.lead.busy(s.second), 90_000, 'the takeovers');
    expect([s.lead.record(s.first)!.continued, s.lead.record(s.second)!.continued]).toEqual([true, true]);
    expect(s.lead.record(s.first)!.target).toBe(made);
    expect(t.pool.pool.runningIds().size).toBe(2);
  });

  it('takes only one of two restarts for one free slot, and gives neither back', async () => {
    const t = await setup({ maxRunning: 1 });
    const s = await withSecond(t);
    const made = await takenBefore(t, s.first, t.chat.id);
    await takenBefore(t, s.second, s.chat.id);
    const free = await busyWith(t, 'one');
    s.beat();

    await free();
    s.lead.tick(LEAD_TIMES.takeoverAfterMs, true);
    // Looked at again at once: the first one's slot is reserved as its takeover starts, so there is none for the second.
    s.lead.tick(1000, true);
    expect([s.lead.leaderOf(s.first), s.lead.leaderOf(s.second)]).toEqual(['cloud', 'mac']);
    await until(() => !s.lead.busy(s.first), 90_000, 'the first takeover');
    s.lead.tick(1000, true);
    expect(s.lead.record(s.second)).toMatchObject({ leader: 'mac', armed: true });
    expect(s.lead.record(s.second)!.failed).toBeUndefined();

    await t.pool.pool.stop(made, 'its turn ended');
    s.lead.tick(1000, true);
    expect(s.lead.leaderOf(s.second)).toBe('cloud');
    await until(() => !s.lead.busy(s.second), 90_000, 'the second takeover');
    expect(s.lead.record(s.second)).toMatchObject({ continued: true });
  });

  const HOUR = 60 * 60_000;
  const CREATED = '1 cloud workspaces were created in the last hour';

  /** The host, with a pool whose clock the test moves, and the one create this hour allows already spent. */
  async function createsSpent(limits: { maxRunning?: number } = {}) {
    const clock = { later: 0 };
    const t = await setup({ ...limits, maxCreatesPerHour: 1 }, PERSON, () => Date.now() + clock.later);
    await t.env.pass();
    const free = await busyWith(t, 'other');
    const id = t.workspaceId();
    let seq = 0;
    /** The Mac's beat: its turn running, and fenced. */
    const beat = () => leadOf(stack.host).hear({ type: 'lead-beat', boot: 'b', seq: ++seq, workspaces: [{ id, running: [t.chat.id], armed: 1 }] })![0]!;
    return { ...t, clock, free, id, beat };
  }

  const taken = async (id: string) => {
    await until(() => !leadOf(stack.host).busy(id), 60_000, 'the takeover');
    expect(leadOf(stack.host).record(id)).toMatchObject({ leader: 'cloud', continued: true });
  };

  it('queues at the hourly create limit, creates nothing while it holds, and takes over once the hour has passed', async () => {
    const t = await createsSpent();
    await t.free();
    expect(t.beat()).toMatchObject({ leader: 'mac', armable: false, queued: true, why: CREATED });
    const lead = leadOf(stack.host);
    expect(lead.queued(t.id)).toBe(true);
    // The Mac is gone from here: nothing but the host's own clock.
    lead.tick(LEAD_TIMES.takeoverAfterMs, true);
    t.clock.later = HOUR - 60_000;
    lead.tick(1000, true);
    expect(lead.leaderOf(t.id)).toBe('mac');
    expect(stack.host.machines.all()).toHaveLength(1);
    // Waiting is asking, not creating: nothing was refused at admission, so no notice was raised.
    expect(stack.host.store.audit().filter((e) => e.event === 'cap-refused')).toEqual([]);

    t.clock.later = HOUR + 1000;
    lead.tick(1000, true);
    expect(lead.leaderOf(t.id)).toBe('cloud');
    await taken(t.id);
    expect(stack.host.machines.all()).toHaveLength(2);
  });

  it('keeps the line and the count of creates through a restart of the host', async () => {
    const t = await createsSpent();
    await t.free();
    t.beat();
    const place = leadOf(stack.host).record(t.id)!.place;
    // The one create the hour allows is in the host's ledger, not in the machine: it counts after the machine is gone.
    await t.pool.pool.destroyWorkspace(stack.host.machines.all()[0]!.workspaceId, 'done');

    await t.restart();
    const lead = leadOf(stack.host);
    expect(lead.record(t.id)).toMatchObject({ leader: 'mac', armed: true, running: [t.chat.id], place });
    lead.tick(LEAD_TIMES.takeoverAfterMs, true);
    lead.tick(1000, true);
    expect(lead.leaderOf(t.id)).toBe('mac');
    expect(stack.host.machines.all()).toHaveLength(1);

    t.clock.later = HOUR + 1000;
    lead.tick(1000, true);
    await taken(t.id);
    expect(stack.host.machines.all()).toHaveLength(2);
  });

  it.each(['the running limit', 'the hourly create limit'] as const)('waits for both limits when both block, %s clearing first', async (first) => {
    const t = await createsSpent({ maxRunning: 1 });
    expect(t.beat()).toMatchObject({ queued: true, why: CREATED });
    const lead = leadOf(stack.host);
    lead.tick(LEAD_TIMES.takeoverAfterMs, true);

    if (first === 'the running limit') await t.free();
    else t.clock.later = HOUR + 1000;
    expect(t.beat()).toMatchObject({ queued: true, why: first === 'the running limit' ? CREATED : '1 cloud workspaces are already running' });
    // That beat was heard: the Mac has to be silent again, or nothing would be taken whatever the other limit does.
    lead.tick(LEAD_TIMES.takeoverAfterMs, true);
    expect(lead.cloudRuns(t.id)).toBe('now');
    expect(lead.leaderOf(t.id)).toBe('mac');
    expect(stack.host.machines.all()).toHaveLength(1);

    if (first === 'the running limit') t.clock.later = HOUR + 1000;
    else await t.free();
    lead.tick(1000, true);
    await taken(t.id);
    expect(stack.host.machines.all()).toHaveLength(2);
  });

  it('says how many were created apart from how many are ahead in line', async () => {
    const t = await setup({ maxCreatesPerHour: 2 });
    await t.env.pass();
    const why = (ahead: number) => t.takeover.blocker(t.workspaceId(), [t.chat.id], ahead);
    expect(why(2)).toBe('2 cloud workspaces are ahead in line, and only 2 may be created in an hour');
    await busyWith(t, 'other');
    expect(why(1)).toBe('1 cloud workspace was created in the last hour and 1 more is ahead in line');
  });

  it('does not queue at the hourly create limit while the month’s budget is spent', async () => {
    const t = await createsSpent();
    await t.free();
    t.pool.pool.budgetStopped = monthStart(t.pool.pool.now());
    const row = t.beat();
    expect(row).toMatchObject({ armable: false, why: 'Monthly machine-hour budget reached' });
    expect(row).not.toHaveProperty('queued');
  });

  it('does not hold at the hourly create limit a takeover that wakes a workspace it made before', async () => {
    const t = await setup({ maxCreatesPerHour: 1 });
    await t.env.pass();
    // That takeover is the one create this hour allows.
    const made = await takenBefore(t, t.workspaceId(), t.chat.id);
    expect(t.takeover.blocker(t.workspaceId(), [t.chat.id], 0)).toBeNull();
    await t.takeover.take(t.workspaceId(), { ...t.record(), epoch: 20 }, progress());
    expect(stack.host.machines.all().map((r) => r.workspaceId)).toEqual([made]);
  });

  // The first lid-close test's second block: with usage unread no lease is renewed, so a takeover could not run.
  it('does not tell the Mac it could continue while the host cannot read its usage', async () => {
    const t = await setup();
    await t.env.pass();
    const fly = t.pool.pool.fly;
    const read = fly.monthCents;
    fly.monthCents = async () => {
      throw new Error('Sprites API 502 internal_error');
    };
    t.pool.pool.limits.maxMonthlyCents = 3000;
    await t.pool.pool.meter();
    expect(t.takeover.blocker(t.workspaceId(), [t.chat.id], 0)).toBe('your cloud host cannot read its usage from Fly, so nothing can run there yet');
    fly.monthCents = read;
    await t.pool.pool.meter();
    expect(t.takeover.blocker(t.workspaceId(), [t.chat.id], 0)).toBeNull();
  });

  it('names a workspace whose running time it cannot tell, not the usage, when that is what holds it', async () => {
    const t = await setup();
    await t.env.pass();
    const other = await t.pool.pool.create('other', { project: '/p/other', repo: 'owner/repo', branch: 'main', title: 'Other', harness: 'claude' });
    expect(other.state).toBe('applied');
    const fly = t.pool.pool.fly;
    const read = fly.machineEvents.bind(fly);
    fly.machineEvents = async () => {
      throw new Error('Fly GET events: 500');
    };
    await t.pool.pool.meter();
    expect(t.takeover.blocker(t.workspaceId(), [t.chat.id], 0)).toBe('your cloud host cannot tell how long a cloud workspace ran, from what Fly reports, so nothing can run there yet');
    fly.machineEvents = read;
    await t.pool.pool.meter();
    expect(t.takeover.blocker(t.workspaceId(), [t.chat.id], 0)).toBeNull();
  });

  it('carries the commits of a branch GitHub no longer has', async () => {
    const t = await setup();
    // Pushed, merged by squash and deleted there: the Mac still has refs/remotes/origin/feature.
    git(t.checkout, 'push', '-q', 'origin', 'feature');
    git(t.hub, 'update-ref', '-d', 'refs/heads/feature');
    await t.env.pass();
    await t.takeover.take(t.workspaceId(), t.record(), progress());
    const [row] = stack.host.machines.all();
    const cloud = join(t.pool.volumeFor(row!.workspaceId)!, 'checkout');
    expect(git(cloud, 'rev-parse', 'HEAD')).toBe(git(t.checkout, 'rev-parse', 'HEAD'));
    expect(git(cloud, 'status', '--porcelain')).toBe(git(t.checkout, 'status', '--porcelain'));
  });

  // The second lid-close test: a workspace runs the code of the release it was made from, so a fix never reaches it.
  it('makes a new workspace, not one from an earlier release, and keeps using one that holds kept work', async () => {
    const t = await setup();
    await t.env.pass();
    let first = '';
    await t.takeover.take(t.workspaceId(), t.record(), progress((id) => (first = id)));
    await until(() => t.pool.hostFor(first)!.store.chat(t.chat.id)?.turns.some((turn) => turn.state === 'done') === true, 20_000, 'the cloud turn');
    // Until the stop has ended: the row reads stopped a moment before, and a start would cross it.
    const stopped = (id: string) => until(() => stack.host.store.audit().some((e) => e.event === 'machine-stopped' && e.data.workspace === id), 10_000, 'stopped');
    t.takeover.release!(first);
    await stopped(first);
    expect(stack.host.machines.byWorkspace(first)!.image).toBe(t.pool.pool.config.image);
    // Said in the journal, so a device that has caught up stops listing the copy.
    const journaled: Record<string, CloudRow> = {};
    for (const e of stack.host.journal.all()) applyWorkspaceEntry(journaled, e);
    expect(journaled[first]?.returned).toBe(true);

    t.pool.pool.config.image = 'the-next-release';
    let second = '';
    await t.takeover.take(t.workspaceId(), { ...t.record(), epoch: 4 }, progress((id) => (second = id)));
    expect(second).not.toBe(first);
    expect(stack.host.machines.byWorkspace(second)!.image).toBe('the-next-release');

    // Work kept for the person is only there, so it is still that one.
    await until(() => t.pool.hostFor(second)!.store.chat(t.chat.id)?.turns.some((turn) => turn.state === 'done') === true, 20_000, 'the second cloud turn');
    t.takeover.release!(second);
    await stopped(second);
    stack.host.machines.update(second, { kept: 1 });
    t.pool.pool.config.image = 'a-third-release';
    let third = '';
    await t.takeover.take(t.workspaceId(), { ...t.record(), epoch: 6 }, progress((id) => (third = id)));
    expect(third).toBe(second);
  });

  it('says the clone failed, and why, when the new workspace has no repository', async () => {
    const t = await setup();
    await t.env.pass();
    rmSync(t.hub, { recursive: true, force: true });
    await expect(t.takeover.take(t.workspaceId(), t.record(), progress())).rejects.toThrow(/the repository could not be cloned there: fatal: .*(not found|not appear|does not exist|Could not)/i);
  });

  it('uses the workspace it made again once its work is back, and names what was not copied', async () => {
    const t = await setup();
    await t.env.pass();
    let target = '';
    await t.takeover.take(t.workspaceId(), t.record(), progress((id) => (target = id)));
    const host = t.pool.hostFor(target)!;
    const turns = () => host.store.chat(t.chat.id)?.turns.filter((turn) => turn.state === 'done').length ?? 0;
    await until(() => turns() === 1, 20_000, 'the cloud turn');
    const cloud = join(t.pool.volumeFor(target)!, 'checkout');
    writeFileSync(join(cloud, 'cloud-only.txt'), 'left here\n');

    t.takeover.release!(target);
    await until(() => stack.host.machines.byWorkspace(target)?.state === 'stopped', 10_000, 'stopped');
    // The Mac goes on, with a file too large to copy among its changes.
    writeFileSync(join(t.checkout, 'kept.txt'), 'one\ntwo\nthree\n');
    writeFileSync(join(t.checkout, 'huge.bin'), Buffer.alloc(11 * 1024 * 1024));
    await t.env.pass();

    await t.takeover.take(t.workspaceId(), { ...t.record(), epoch: 4 }, progress((id) => (target = id)));
    expect(stack.host.machines.all().map((r) => r.workspaceId)).toEqual([target]);
    expect(stack.host.machines.byWorkspace(target)!.returned).toBeUndefined();
    expect(readFileSync(join(cloud, 'kept.txt'), 'utf8')).toBe('one\ntwo\nthree\n');
    // What was only here is set aside, not taken for the Mac's and not lost.
    expect(existsSync(join(cloud, 'cloud-only.txt'))).toBe(false);
    expect(git(cloud, 'show', 'stash@{0}^3:cloud-only.txt')).toBe('left here');
    const again = () => t.pool.hostFor(target)!.store.messages(t.chat.id).filter((m) => m.role === 'user').map((m) => m.text);
    await until(() => again().length === 2, 20_000, 'told to go on');
    expect(again()).toEqual(['fix the thing', `${CONTINUE_PROMPT}\n\nNot copied from your Mac, so missing or out of date here: huge.bin (too large to copy).`]);
  });

  it('authors commits there as the Mac would, the repo’s config over the person’s', async () => {
    const t = await setup();
    git(t.repo, 'config', 'user.email', 'work@example.invalid');
    await t.env.pass();
    await t.takeover.take(t.workspaceId(), t.record(), progress());
    const [row] = stack.host.machines.all();
    const volume = t.pool.volumeFor(row!.workspaceId)!;
    expect(cloudCommit(volume)).toBe('Mac Person <work@example.invalid> / Mac Person <work@example.invalid>');
    expect(JSON.stringify(stack.host.store.audit())).not.toContain('@example.invalid');

    // Changed on the Mac with no file changed: the cloud host still hears of it.
    git(t.repo, 'config', 'user.name', 'Work Name');
    await t.env.pass();
    expect(mirrorState(stack.host).mirror.filesSet(t.workspaceId())!.identity).toEqual({ name: 'Work Name', email: 'work@example.invalid' });
  });

  it('makes no name or email up when the Mac has none, and tells the agent that goes on', async () => {
    const t = await setup({}, '');
    await t.env.pass();
    let target = '';
    await t.takeover.take(t.workspaceId(), t.record(), progress((id) => (target = id)));
    const volume = t.pool.volumeFor(target)!;
    expect(() => cloudCommit(volume)).toThrow(/auto-detection is disabled/);
    expect(readFileSync(join(volume, 'checkout', '.git', 'config'), 'utf8')).not.toMatch(/^\s*(name|email)\s*=/m);
    const told = () => t.pool.hostFor(target)!.store.messages(t.chat.id).filter((m) => m.role === 'user').map((m) => m.text);
    await until(() => told().length === 2, 20_000, 'told to go on');
    expect(told()[1]).toContain('git user.name and user.email (your Mac has none set for this repository: ask the person before setting one');
  });

  it('drops from a reused workspace the name or email the Mac no longer has', async () => {
    const t = await setup();
    let target = '';
    const take = async (epoch: number) => {
      await t.env.pass();
      await t.takeover.take(t.workspaceId(), { ...t.record(), epoch }, progress((id) => (target = id)));
      await until(() => t.pool.hostFor(target)!.store.chat(t.chat.id)?.turns.at(-1)?.state === 'done', 20_000, 'the cloud turn');
    };
    const giveBack = async () => {
      const stops = () => stack.host.store.audit().filter((e) => e.event === 'machine-stopped' && e.data.workspace === target).length;
      const before = stops();
      t.takeover.release!(target);
      // Until the stop has ended: a start would cross it.
      await until(() => stops() > before, 10_000, 'stopped');
    };
    const onTheMac = (config: string) => writeFileSync(process.env.GIT_CONFIG_GLOBAL!, config);

    await take(2);
    const first = target;
    const volume = t.pool.volumeFor(first)!;
    expect(cloudCommit(volume)).toContain('<person@example.invalid>');

    await giveBack();
    onTheMac('[user]\n\tname = Mac Person\n');
    await take(4);
    expect(target).toBe(first);
    expect(() => cloudCommit(volume)).toThrow(/no email was given and auto-detection is disabled/);

    await giveBack();
    onTheMac('');
    await take(6);
    expect(() => cloudCommit(volume)).toThrow(/auto-detection is disabled/);
    expect(readFileSync(join(volume, 'checkout', '.git', 'config'), 'utf8')).not.toMatch(/^\s*(name|email)\s*=/m);
  });
});
