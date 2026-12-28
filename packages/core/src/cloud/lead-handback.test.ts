import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claudeProjectDirName } from '../mirror/session-files.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import { lastErrorField } from '../remote/phone-preview.js';
import { listThreads, readThread, updateThread, writeThread } from '../store/thread-store.js';
import { CLOUD_ALSO_PREFIX, CLOUD_HEADING_PREFIX, isResumeNote } from '../threads/injected-notices.js';
import { leadOf } from './host/host-lead-wiring.js';
import { mirrorState } from './host/host-mirror-ops.js';
import { setCloudLeadSend } from './lead-wake.js';
import { CONTINUE_PROMPT } from './host/host-takeover.js';
import { MacHandback, type HandbackIO, type HandbackJob } from './lead/mac-handback.js';
import { handbackRequest } from './lead/mac-lead-wiring.js';
import { opFingerprint } from './op-envelope.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { agentMessage, mirrorMac, userMessage } from './testing/mirror-mac.js';
import { startPool } from './testing/pool-stack.js';
import { monthStart } from './host/host-pool.js';
import { Handback } from './workspace/handback.js';

/**
 * F11, the way back end to end (docs/system/self-hosted-cloud.md §25.3): the
 * cloud took a workspace over, worked on it, and the Mac takes it back with
 * its files, commit, session and messages. Real git, relay, host and workspace
 * host; a fake Fly; a stand-in agent.
 */

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const TOKEN = `ghp_${'c4n4ry'.repeat(6)}`;
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const program = (name: string) => [process.execPath, '--import', tsx, fileURLToPath(new URL(`./testing/${name}.ts`, import.meta.url))];

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const line = (content: string) => `${JSON.stringify({ type: 'user', sessionId: SESSION, message: { role: 'user', content } })}\n`;

describe('F11: handing work back to the Mac', { timeout: 120_000 }, () => {
  let stack: CloudStack;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
  });

  /** A Mac workspace with a running turn, taken over by the cloud after the Mac went silent. */
  async function takenOver(before?: (checkout: string) => void, session = line(`fix the thing, the token is ${TOKEN}`), beside?: (sessionDir: string) => void) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'lead-handback-')));
    closers.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const hub = join(root, 'hub', 'owner', 'repo.git');
    mkdirSync(hub, { recursive: true });
    git(hub, 'init', '-q', '--bare', '-b', 'main');

    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const env = mirrorMac(() => mac, { repoSlug: () => 'owner/repo', stored: () => listThreads() });
    closers.push(() => env.close(), () => mac.close());

    const repo = env.project('app');
    git(repo, 'init', '-q', '-b', 'main');
    // The Mac has a git identity, as one that commits does.
    git(repo, 'config', 'user.name', 't');
    git(repo, 'config', 'user.email', 't@example.invalid');
    writeFileSync(join(repo, 'kept.txt'), 'one\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'first');
    git(repo, 'remote', 'add', 'origin', hub);
    git(repo, 'push', '-q', 'origin', 'main');
    const checkout = join(env.dir, 'worktrees', 'feature');
    git(repo, 'worktree', 'add', '-q', '-b', 'feature', checkout);
    writeFileSync(join(checkout, 'kept.txt'), 'one\ntwo\n');
    before?.(checkout);

    const chat = env.chat(repo, { title: 'Fix it', worktreePath: checkout, branchName: 'feature', status: 'running', sessionId: SESSION });
    env.say(chat, userMessage('fix the thing'), agentMessage('Working on it.'));
    writeThread(chat);
    const sessionDir = join(env.dir, 'claude', 'projects', claudeProjectDirName(realpathSync(checkout)));
    mkdirSync(sessionDir, { recursive: true });
    const macSession = join(sessionDir, `${SESSION}.jsonl`);
    writeFileSync(macSession, session);
    beside?.(join(sessionDir, SESSION));

    const pool = await startPool(stack, { gitBase: `file://${join(root, 'hub')}/`, handoffArgv: program('handoff-apply-main'), handbackArgv: program('handback-export-main') });
    closers.push(() => pool.close());
    await env.pass();

    // The Mac arms, says so, and is not heard again.
    const lead = leadOf(stack.host);
    const workspaceId = mirrorState(stack.host).mirror.directory().workspaces[0]!.id;
    lead.hear({ type: 'lead-beat', boot: 'b', seq: 1, workspaces: [{ id: workspaceId, running: [chat.id], armed: 1 }] });
    lead.tick(6 * 60_000, true);
    await until(() => lead.record(workspaceId)?.continued === true, 60_000, 'the takeover');
    const target = lead.record(workspaceId)!.target!;
    const host = pool.hostFor(target)!;
    await until(() => host.store.chat(chat.id)?.turns.some((t) => t.state === 'done') === true, 20_000, 'the cloud turn');
    const volume = pool.volumeFor(target)!;
    const cloud = join(volume, 'checkout');
    const cloudSession = join(volume, 'home', '.claude', 'projects', claudeProjectDirName(realpathSync(cloud)), `${SESSION}.jsonl`);

    // What the Mac does when it hears the cloud leads: its turn ended.
    updateThread(chat.id, { status: 'stopped' });
    const running: string[] = [];
    const io: HandbackIO = {
      returned: (ids) => env.mirror.resend(ids),
      dir: () => env.settingsDir,
      request: handbackRequest(() => mac),
      configHome: () => join(env.dir, 'claude'),
      turnRunning: (path) => running.includes(path),
      audit: () => undefined,
      changed: () => undefined,
    };
    const back = new MacHandback(io);
    const job: HandbackJob = { path: checkout, workspaceId, epoch: 2, kept: false, since: Date.now(), cut: [chat.id] };
    /** The same Mac, whose word that it is done meets `lose`: what happens to it on the way. */
    const lossy = (lose: 'reply' | 'request' | 'refused') =>
      new MacHandback({
        ...io,
        request: async (command, types, ms) => {
          if (command.type !== 'lead-done') return io.request(command, types, ms);
          if (lose === 'request') throw new Error('this Mac dropped');
          if (lose === 'refused') return { type: 'lead-handback-done', rid: command.rid, ok: false };
          await io.request(command, types, ms);
          throw new Error('lead-done timed out');
        },
      });
    return { mac, env, checkout, chat, lead, pool, target, host, cloud, cloudSession, macSession, back, lossy, io, job, running, workspaceId };
  }

  it('brings the cloud’s commit, files, session and messages, and only then gives the Mac the lead', async () => {
    const t = await takenOver();
    // It is a worker: its Lead hears how the cloud turn went, as after a turn here.
    const boss = t.env.chat(join(t.env.dir, 'lead'), { title: 'Lead', sourceType: 'orchestration', repoPath: GLOBAL_WORKSPACE_ID });
    writeThread(boss);
    updateThread(t.chat.id, { parentThreadId: boss.id });
    const woke: [string, string[]][] = [];
    setCloudLeadSend(async (to, _text, opts) => void woke.push([to, (opts.wake ?? []).map((w) => w.kind)]));
    closers.push(() => setCloudLeadSend(null));
    writeFileSync(join(t.cloud, 'committed-there.txt'), 'by the cloud\n');
    git(t.cloud, 'add', 'committed-there.txt');
    git(t.cloud, 'commit', '-q', '-m', 'cloud work');
    writeFileSync(join(t.cloud, 'kept.txt'), 'one\ntwo\nthree\n');
    writeFileSync(join(t.cloud, 'new-there.txt'), 'untracked\n');
    appendFileSync(t.cloudSession, line('a cloud turn'));
    expect(readFileSync(t.cloudSession, 'utf8')).not.toContain(TOKEN);

    await t.back.offer(t.job);
    expect(t.back.why(t.checkout)).toBeUndefined();

    expect(git(t.checkout, 'rev-parse', 'HEAD')).toBe(git(t.cloud, 'rev-parse', 'HEAD'));
    expect(readFileSync(join(t.checkout, 'kept.txt'), 'utf8')).toBe('one\ntwo\nthree\n');
    expect(readFileSync(join(t.checkout, 'committed-there.txt'), 'utf8')).toBe('by the cloud\n');
    expect(readFileSync(join(t.checkout, 'new-there.txt'), 'utf8')).toBe('untracked\n');
    // The cloud's turns are in the session, and the stars did not go over the Mac's own line.
    expect(readFileSync(t.macSession, 'utf8')).toBe(line(`fix the thing, the token is ${TOKEN}`) + line('a cloud turn'));
    expect(woke).toEqual([[boss.id, ['completed']]]);
    const thread = readThread(t.chat.id)!;
    // Cut off here, finished there: it no longer reads stopped.
    expect(thread.status).toBe('idle');
    expect(thread.sessionId).toBe(SESSION);
    expect(thread.messages.map((m) => m.text).filter((text) => text === 'fix the thing')).toHaveLength(1);
    expect(thread.messages.some((m) => m.text.startsWith(CLOUD_HEADING_PREFIX))).toBe(true);
    expect(thread.messages.filter((m) => m.text === CONTINUE_PROMPT)).toHaveLength(1);
    expect(t.lead.record(t.workspaceId)).toMatchObject({ leader: 'mac', epoch: 3 });
    expect(t.back.cards()).toEqual({});

    // The cloud copy stays, and takes nothing more.
    expect(stack.host.machines.byWorkspace(t.target)).toMatchObject({ returned: expect.any(Number) });
    const op = { opId: 'late-send', kind: 'send', target: `workspace:${t.target}`, principal: 'phone', payload: { chatId: t.chat.id, title: 'Fix it', text: 'more' } };
    expect(await t.pool.workspaces.forward(t.target, { ...op, fp: opFingerprint(op), createdAt: Date.now() }, { wake: false })).toMatchObject({ state: 'refused' });

    // The mirror takes the session again, whole: the next takeover continues from it.
    await t.env.pass();
    const held = mirrorState(stack.host).mirror.handoff(t.chat.id).session!;
    expect(Buffer.from(held.files[0]!.data, 'base64').toString('utf8')).toContain('a cloud turn');

    // Asked again, as after a lost answer: the cloud no longer leads it, and nothing is added.
    const messages = readThread(t.chat.id)!.messages.length;
    await t.back.offer(t.job);
    expect(readThread(t.chat.id)!.messages).toHaveLength(messages);
    expect(woke).toHaveLength(1);
  });

  /** A record the host does not take (Claude's desktop app writes it). */
  const CHECKPOINT = `${JSON.stringify({ type: 'file-history-snapshot', messageId: 'm', snapshot: { messageId: 'm', trackedFileBackups: {}, timestamp: 't' }, isSnapshotUpdate: false })}\n`;

  it.each([
    ['in the first piece sent', line('the start') + CHECKPOINT + line('what came after')],
    ['past the first 256 KB', line('the start') + line('x'.repeat(300 * 1024)) + CHECKPOINT + line('what came after')],
  ])('starts from history when the session holds a checkpoint record %s, and leaves the Mac’s whole', async (_where, session) => {
    const t = await takenOver(undefined, session);
    // None of it is resumed there, and the chat says why it starts over.
    expect(existsSync(t.cloudSession)).toBe(false);
    expect(t.host.store.messages(t.chat.id).filter((m) => isResumeNote(m.text))).toHaveLength(1);

    await t.back.offer(t.job);
    expect(t.back.why(t.checkout)).toBeUndefined();
    expect(readFileSync(t.macSession, 'utf8')).toBe(session);
    const thread = readThread(t.chat.id)!;
    expect(thread.sessionId).toBe(SESSION);
    expect(thread.messages.find((m) => m.text.startsWith(CLOUD_HEADING_PREFIX))!.text).toContain('kept its own agent session');
    // The session here never saw the cloud's turn: the next one is told of it.
    expect(thread.messages.at(-1)!.text.startsWith(CLOUD_ALSO_PREFIX)).toBe(true);
    expect(thread.messages.at(-1)!.text).toContain(CONTINUE_PROMPT);
  });

  it('takes the cloud’s turn when only a subagent’s note differs, and keeps the Mac’s note', async () => {
    const note = (dir: string, name: string) => join(dir, 'subagents', `agent-${name}.meta.json`);
    const transcript = (dir: string, name: string) => join(dir, 'subagents', `agent-${name}.jsonl`);
    let mine = '';
    const t = await takenOver(undefined, undefined, (dir) => {
      mine = dir;
      mkdirSync(join(dir, 'subagents'), { recursive: true });
      writeFileSync(transcript(dir, 'a'), line('what the subagent did'));
      writeFileSync(note(dir, 'a'), '{"agentType":"Explore"}');
    });
    // Claude rewrites the note when the subagent finishes; the cloud keeps the first one.
    writeFileSync(note(mine, 'a'), '{"agentType":"Explore","finished":true}');
    const there = t.cloudSession.replace(/\.jsonl$/, '');
    writeFileSync(transcript(there, 'b'), line('a subagent in the cloud'));
    writeFileSync(note(there, 'b'), '{"agentType":"Plan","finished":true}');
    appendFileSync(t.cloudSession, line('a cloud turn'));

    await t.back.offer(t.job);
    expect(t.back.why(t.checkout)).toBeUndefined();
    expect(readFileSync(t.macSession, 'utf8')).toContain('a cloud turn');
    expect(readFileSync(note(mine, 'a'), 'utf8')).toBe('{"agentType":"Explore","finished":true}');
    // What only the cloud made comes along.
    expect(readFileSync(transcript(mine, 'b'), 'utf8')).toBe(line('a subagent in the cloud'));
    expect(readFileSync(note(mine, 'b'), 'utf8')).toBe('{"agentType":"Plan","finished":true}');
    expect(readThread(t.chat.id)!.messages.some((m) => m.text.startsWith(CLOUD_ALSO_PREFIX))).toBe(false);
  });

  it('keeps the Mac’s session when it and the cloud’s both went on', async () => {
    const t = await takenOver();
    // Written here after the last copy the cloud got.
    appendFileSync(t.macSession, line('a line only this Mac has'));
    const mine = readFileSync(t.macSession, 'utf8');
    appendFileSync(t.cloudSession, line('a cloud turn'));

    await t.back.offer(t.job);
    expect(t.back.why(t.checkout)).toBeUndefined();
    expect(readFileSync(t.macSession, 'utf8')).toBe(mine);
    const thread = readThread(t.chat.id)!;
    expect(thread.sessionId).toBe(SESSION);
    expect(thread.messages.at(-1)!.text.startsWith(CLOUD_ALSO_PREFIX)).toBe(true);
  });

  it('takes it again, after it came back, in the same cloud workspace with what the Mac has now', async () => {
    const t = await takenOver();
    appendFileSync(t.cloudSession, line('a cloud turn'));
    writeFileSync(join(t.cloud, 'new-there.txt'), 'by the cloud\n');
    await t.back.offer(t.job);
    expect(t.lead.record(t.workspaceId)).toMatchObject({ leader: 'mac', epoch: 3 });

    // The Mac works on, and drops with a turn running.
    writeFileSync(join(t.checkout, 'new-there.txt'), 'by the cloud\nthen the Mac\n');
    appendFileSync(t.macSession, line('a Mac turn'));
    updateThread(t.chat.id, { status: 'running' });
    await t.env.pass();
    t.lead.hear({ type: 'lead-beat', boot: 'b', seq: 2, workspaces: [{ id: t.workspaceId, running: [t.chat.id], armed: 3 }] });
    t.lead.tick(6 * 60_000, true);
    await until(() => t.lead.record(t.workspaceId)?.continued === true, 60_000, 'the second takeover');

    expect(t.lead.record(t.workspaceId)!.target).toBe(t.target);
    expect(stack.host.machines.all()).toHaveLength(1);
    expect(stack.host.machines.byWorkspace(t.target)!.returned).toBeUndefined();
    expect(readFileSync(join(t.cloud, 'new-there.txt'), 'utf8')).toBe('by the cloud\nthen the Mac\n');
    expect(readFileSync(t.cloudSession, 'utf8')).toContain('a Mac turn');
    const told = () => t.pool.hostFor(t.target)!.store.messages(t.chat.id).filter((m) => m.text === CONTINUE_PROMPT).length;
    await until(() => told() === 2, 20_000, 'told to go on again');
  });

  it('moves nothing while the cloud is working, unless the person asks; then queued messages come along', async () => {
    const t = await takenOver();
    const send = (opId: string, text: string) => {
      const op = { opId, kind: 'send', target: `workspace:${t.target}`, principal: 'phone', payload: { chatId: t.chat.id, title: 'Fix it', text } };
      return t.pool.workspaces.forward(t.target, { ...op, fp: opFingerprint(op), createdAt: Date.now() }, { wake: true });
    };
    await send('held-turn', 'please hold');
    await until(() => t.host.runningTurns() === 1, 20_000, 'a running cloud turn');
    await send('after', 'and then this');
    // Typed on the Mac while the cloud led: it is kept, behind what waited there.
    updateThread(t.chat.id, { queue: ['typed here'], queuePerson: [true] });
    writeFileSync(join(t.cloud, 'kept.txt'), 'one\ntwo\nhalfway\n');

    await t.back.offer(t.job);
    expect(t.back.why(t.checkout)).toBe('agents are still working there');
    // Nothing failed: it comes back when done, and working here without it is not offered.
    expect(t.back.stuck(t.checkout)).toBe(false);
    expect(readFileSync(join(t.checkout, 'kept.txt'), 'utf8')).toBe('one\ntwo\n');
    expect(t.lead.leaderOf(t.workspaceId)).toBe('cloud');

    await t.back.offer({ ...t.job, now: true });
    expect(t.back.why(t.checkout)).toBeUndefined();
    expect(t.host.runningTurns()).toBe(0);
    expect(readFileSync(join(t.checkout, 'kept.txt'), 'utf8')).toBe('one\ntwo\nhalfway\n');
    expect(readThread(t.chat.id)).toMatchObject({ queue: ['and then this', 'typed here'], status: 'queued' });
    expect(t.host.store.chat(t.chat.id)!.queue).toEqual([]);
    expect(t.lead.leaderOf(t.workspaceId)).toBe('mac');
  });

  it('holds env files the cloud changed or made, and writes them with this Mac’s own lines on a yes', async () => {
    const t = await takenOver((checkout) => writeFileSync(join(checkout, '.env'), `A=1\nGH_TOKEN=${TOKEN}\n`));
    expect(readFileSync(join(t.cloud, '.env'), 'utf8')).toBe('A=1\n');
    writeFileSync(join(t.cloud, '.env'), 'A=2\n');
    writeFileSync(join(t.cloud, '.env.local'), 'B=made there\n');

    await t.back.offer(t.job);
    expect(readFileSync(join(t.checkout, '.env'), 'utf8')).toBe(`A=1\nGH_TOKEN=${TOKEN}\n`);
    expect(existsSync(join(t.checkout, '.env.local'))).toBe(false);
    const [card] = Object.values(t.back.cards());
    expect(card).toMatchObject({ release: true, pending: false, env: ['.env', '.env.local'], paths: ['.env', '.env.local'] });

    await t.back.release(t.checkout);
    expect(readFileSync(join(t.checkout, '.env'), 'utf8')).toBe(`A=2\nGH_TOKEN=${TOKEN}\n`);
    expect(readFileSync(join(t.checkout, '.env.local'), 'utf8')).toBe('B=made there\n');
    expect(t.back.cards()).toEqual({});
  });

  it('keeps the env card through a lost answer, says when yours changed since, and holds what it cannot write', async () => {
    const t = await takenOver((checkout) => writeFileSync(join(checkout, '.env'), `A=1\nGH_TOKEN=${TOKEN}\n`));
    writeFileSync(join(t.cloud, '.env'), 'A=2\n');
    writeFileSync(join(t.cloud, '.env.local'), 'B=made there\n');
    const lost = t.lossy('reply');
    await lost.offer(t.job);
    expect(lost.cards()).toEqual({});
    await lost.settle(t.checkout);
    expect(Object.values(lost.cards())[0]).toMatchObject({ release: true, env: ['.env', '.env.local'] });

    // After the work came back, the person edits .env, and a folder now sits where .env.local would go.
    writeFileSync(join(t.checkout, '.env'), `A=3\nGH_TOKEN=${TOKEN}\n`);
    mkdirSync(join(t.checkout, '.env.local'));
    await lost.release(t.checkout);
    expect(readFileSync(join(t.checkout, '.env'), 'utf8')).toBe(`A=2\nGH_TOKEN=${TOKEN}\n`);
    const [card] = Object.values(lost.cards());
    expect(card!.note).toContain('Your .env changed after the work came back');
    expect(card!.note).toContain('.env.local (not a file here)');
    expect(card).toMatchObject({ release: true, env: ['.env.local'], paths: ['.env.local'] });

    rmSync(join(t.checkout, '.env.local'), { recursive: true });
    await lost.release(t.checkout);
    expect(readFileSync(join(t.checkout, '.env.local'), 'utf8')).toBe('B=made there\n');
    expect(lost.cards()).toEqual({});
  });

  it('holds what runs by itself on this Mac until the person releases it, or keeps their own', async () => {
    const t = await takenOver();
    writeFileSync(join(t.cloud, 'kept.txt'), 'one\ntwo\ncloud\n');
    mkdirSync(join(t.cloud, '.vscode'), { recursive: true });
    writeFileSync(join(t.cloud, '.vscode', 'tasks.json'), '{"from":"cloud"}\n');
    writeFileSync(join(t.cloud, '.mcp.json'), '{"from":"cloud"}\n');
    await t.back.offer(t.job);
    // The rest is in and the Mac leads; the two that run by themselves wait.
    expect(readFileSync(join(t.checkout, 'kept.txt'), 'utf8')).toBe('one\ntwo\ncloud\n');
    expect(existsSync(join(t.checkout, '.mcp.json'))).toBe(false);
    expect(t.lead.leaderOf(t.workspaceId)).toBe('mac');
    const [card] = Object.values(t.back.cards());
    expect(card).toMatchObject({ release: true, pending: false, paths: expect.arrayContaining(['.mcp.json', '.vscode/tasks.json']) });

    await t.back.release(t.checkout);
    expect(readFileSync(join(t.checkout, '.mcp.json'), 'utf8')).toBe('{"from":"cloud"}\n');
    expect(readFileSync(join(t.checkout, '.vscode', 'tasks.json'), 'utf8')).toBe('{"from":"cloud"}\n');
    expect(t.back.cards()).toEqual({});
  });

  it('brings nothing back over a cloud commit that changes a held file until the person releases it', async () => {
    const t = await takenOver();
    writeFileSync(join(t.cloud, '.envrc'), 'export FROM=cloud\n');
    git(t.cloud, 'add', '.envrc');
    git(t.cloud, 'commit', '-q', '-m', 'adds an envrc');
    const before = git(t.checkout, 'rev-parse', 'HEAD');
    await t.back.offer(t.job);
    expect(git(t.checkout, 'rev-parse', 'HEAD')).toBe(before);
    expect(t.lead.leaderOf(t.workspaceId)).toBe('cloud');
    // The release brings the work back, and with it the chats this Mac cut off.
    expect(Object.values(t.back.cards())[0]).toMatchObject({ pending: true, release: true, paths: ['.envrc'], cut: [t.chat.id] });
    // It cannot be dismissed: the commits are still on the other side.
    await t.back.dismiss(t.checkout);
    expect(Object.keys(t.back.cards())).toHaveLength(1);

    await t.back.release(t.checkout);
    expect(git(t.checkout, 'rev-parse', 'HEAD')).toBe(git(t.cloud, 'rev-parse', 'HEAD'));
    expect(t.lead.leaderOf(t.workspaceId)).toBe('mac');
    expect(t.back.cards()).toEqual({});
  });

  it('keeps the cloud leading while a turn runs on this Mac', async () => {
    const t = await takenOver();
    writeFileSync(join(t.cloud, 'kept.txt'), 'one\ntwo\ncloud\n');
    t.running.push(t.checkout);
    await t.back.offer({ ...t.job, kept: true });
    expect(t.back.why(t.checkout)).toBe('a turn is running here');
    expect(readFileSync(join(t.checkout, 'kept.txt'), 'utf8')).toBe('one\ntwo\n');
    expect(t.lead.leaderOf(t.workspaceId)).toBe('cloud');
  });

  it.each([
    ['once nothing runs there', false],
    ['with Move here now, while another chat works there', true],
  ])('keeps a chat stopped in the cloud stopped %s, so neither side’s queued message runs by itself', async (_when, now) => {
    const t = await takenOver();
    const forward = (opId: string, kind: 'send' | 'stop', payload: Record<string, unknown>) => {
      const op = { opId, kind, target: `workspace:${t.target}`, principal: 'phone', payload: { chatId: t.chat.id, ...payload } };
      return t.pool.workspaces.forward(t.target, { ...op, fp: opFingerprint(op), createdAt: Date.now() }, { wake: true });
    };
    await forward('held-turn', 'send', { title: 'Fix it', text: 'please hold' });
    await until(() => t.host.runningTurns() === 1, 20_000, 'a running cloud turn');
    await forward('after', 'send', { title: 'Fix it', text: 'and then this' });
    await forward('stop-it', 'stop', { turnId: t.host.store.chat(t.chat.id)!.turns.at(-1)!.turnId });
    await until(() => t.host.runningTurns() === 0, 20_000, 'the stop');
    // Queued on the Mac behind the turn it cut off, which would otherwise start it.
    updateThread(t.chat.id, { queue: ['typed here'], queuePerson: [true] });
    if (now) {
      await forward('held-other', 'send', { chatId: 'second', title: 'Second', text: 'please hold' });
      await until(() => t.host.runningTurns() === 1, 20_000, 'the other chat’s turn');
    }

    await t.back.offer({ ...t.job, now });
    expect(t.back.why(t.checkout)).toBeUndefined();
    expect(readThread(t.chat.id)).toMatchObject({ queue: ['and then this', 'typed here'], status: 'stopped', stop: { kind: 'stop' } });
    // The phone shows an ordinary stop: no reason line, no notice.
    expect(lastErrorField(readThread(t.chat.id)!)).toEqual({});
  });

  it('holds what an unrecorded return took from the queue when the chat ran on, though Move here now stops it again', async () => {
    const t = await takenOver();
    const forward = (opId: string, kind: 'send' | 'stop', payload: Record<string, unknown>) => {
      const op = { opId, kind, target: `workspace:${t.target}`, principal: 'phone', payload: { chatId: t.chat.id, ...payload } };
      return t.pool.workspaces.forward(t.target, { ...op, fp: opFingerprint(op), createdAt: Date.now() }, { wake: true });
    };
    await forward('held-turn', 'send', { title: 'Fix it', text: 'please hold' });
    await until(() => t.host.runningTurns() === 1, 20_000, 'a running cloud turn');
    await forward('after', 'send', { title: 'Fix it', text: 'and then this' });
    await forward('stop-it', 'stop', { turnId: t.host.store.chat(t.chat.id)!.turns.at(-1)!.turnId });
    await until(() => t.host.runningTurns() === 0, 20_000, 'the stop');

    // The workspace takes the Mac's word once and empties its queue; its answer never reaches the host.
    const receive = Handback.prototype.receive;
    let lost = false;
    const spy = vi.spyOn(Handback.prototype, 'receive').mockImplementation(function (this: Handback, msg) {
      if (msg.step === 'done' && !lost) {
        lost = true;
        const { deps } = this as unknown as { deps: { reply: (id: string, body: Record<string, unknown>) => void } };
        const reply = deps.reply;
        deps.reply = (id) => ((deps.reply = reply), reply(id, { ok: false, error: 'the reply was lost' }));
      }
      return receive.call(this, msg);
    });
    closers.push(() => spy.mockRestore());
    await t.back.offer(t.job);
    expect(lost).toBe(true);
    expect(t.lead.leaderOf(t.workspaceId)).toBe('cloud');

    // It runs on there, and Move here now stops that turn: stopped again, by the move.
    await forward('newer', 'send', { title: 'Fix it', text: 'please hold' });
    await until(() => t.host.runningTurns() === 1, 20_000, 'the newer turn');
    await t.back.offer({ ...t.job, now: true });
    expect(t.back.why(t.checkout)).toBeUndefined();
    expect(readThread(t.chat.id)).toMatchObject({ queue: ['and then this'], status: 'stopped' });
  });

  it('queues, unparks and wakes nothing until the host has the lead back here, and does it once when its answer is lost', async () => {
    const t = await takenOver();
    const boss = t.env.chat(join(t.env.dir, 'lead'), { title: 'Lead', sourceType: 'orchestration', repoPath: GLOBAL_WORKSPACE_ID });
    writeThread(boss);
    updateThread(t.chat.id, { parentThreadId: boss.id });
    const woke: string[] = [];
    setCloudLeadSend(async (to) => void woke.push(to));
    closers.push(() => setCloudLeadSend(null));
    const send = (opId: string, text: string) => {
      const op = { opId, kind: 'send', target: `workspace:${t.target}`, principal: 'phone', payload: { chatId: t.chat.id, title: 'Fix it', text } };
      return t.pool.workspaces.forward(t.target, { ...op, fp: opFingerprint(op), createdAt: Date.now() }, { wake: true });
    };
    await send('held-turn', 'please hold');
    await until(() => t.host.runningTurns() === 1, 20_000, 'a running cloud turn');
    await send('after', 'and then this');
    writeFileSync(join(t.cloud, 'kept.txt'), 'one\ntwo\nthree\n');

    // The host gives the lead back, and its answer never arrives.
    const lost = t.lossy('reply');
    await lost.offer({ ...t.job, now: true });
    expect(t.lead.leaderOf(t.workspaceId)).toBe('mac');
    expect(readFileSync(join(t.checkout, 'kept.txt'), 'utf8')).toBe('one\ntwo\nthree\n');
    expect(readThread(t.chat.id)!.queue).toEqual([]);
    expect(readThread(t.chat.id)!.status).not.toBe('queued');
    expect(woke).toEqual([]);
    expect(lost.why(t.checkout)).toContain('timed out');

    // This Mac hears it leads again: the rest is done from the record.
    await lost.settle(t.checkout);
    expect(readThread(t.chat.id)).toMatchObject({ queue: ['and then this'], status: 'queued' });
    expect(woke).toEqual([boss.id]);
    expect(lost.why(t.checkout)).toBeUndefined();

    // Asked again, the cloud no longer leads it: nothing is queued or woken twice.
    await t.back.offer({ ...t.job, now: true });
    await t.back.settle(t.checkout);
    expect(readThread(t.chat.id)!.queue).toEqual(['and then this']);
    expect(woke).toEqual([boss.id]);
  });

  it('queues on a retry only what the new package says still waits, after a phone send lands before its word', async () => {
    const t = await takenOver();
    const send = (opId: string, text: string) => {
      const op = { opId, kind: 'send', target: `workspace:${t.target}`, principal: 'phone', payload: { chatId: t.chat.id, title: 'Fix it', text } };
      return t.pool.workspaces.forward(t.target, { ...op, fp: opFingerprint(op), createdAt: Date.now() }, { wake: true });
    };
    await send('held-turn', 'please hold');
    await until(() => t.host.runningTurns() === 1, 20_000, 'a running cloud turn');
    await send('after', 'and then this');

    // Move here now. While the Mac applies it, a phone send lands there: the cloud refuses the word, and goes on.
    let landed = false;
    const first = new MacHandback({
      ...t.io,
      request: async (command, types, ms) => {
        if (command.type === 'lead-done' && !landed) {
          landed = true;
          await send('phone', 'from the phone');
        }
        return t.io.request(command, types, ms);
      },
    });
    await first.offer({ ...t.job, now: true });
    expect(t.lead.leaderOf(t.workspaceId)).toBe('cloud');
    expect(readThread(t.chat.id)!.queue).toEqual([]);
    // What waited there runs there.
    await until(() => t.host.runningTurns() === 0 && t.host.store.chat(t.chat.id)!.queue.length === 0, 30_000, 'the cloud ran what waited');
    const ran = t.host.store.messages(t.chat.id).filter((m) => m.text === 'and then this').length;
    expect(ran).toBe(1);

    await t.back.offer({ ...t.job, now: true });
    expect(t.lead.leaderOf(t.workspaceId)).toBe('mac');
    const thread = readThread(t.chat.id)!;
    // It ran once, in the cloud: it comes back as history, and is not queued to run again here.
    expect(thread.queue).not.toContain('and then this');
    expect(thread.messages.filter((m) => m.text === 'and then this')).toHaveLength(1);
  });

  it('merges a retried return from what it already brought, after a drop on the way', async () => {
    const t = await takenOver();
    writeFileSync(join(t.cloud, 'kept.txt'), 'one\ntwo\nthree\n');
    await t.lossy('request').offer(t.job);
    expect(readFileSync(join(t.checkout, 'kept.txt'), 'utf8')).toBe('one\ntwo\nthree\n');
    expect(t.lead.leaderOf(t.workspaceId)).toBe('cloud');

    // The cloud goes on meanwhile: it takes a line back out and commits.
    writeFileSync(join(t.cloud, 'kept.txt'), 'one\ntwo\n');
    writeFileSync(join(t.cloud, 'later.txt'), 'later\n');
    git(t.cloud, 'add', '.');
    git(t.cloud, 'commit', '-q', '-m', 'later cloud work');
    await t.back.offer(t.job);

    expect(t.lead.leaderOf(t.workspaceId)).toBe('mac');
    expect(readFileSync(join(t.checkout, 'kept.txt'), 'utf8')).toBe('one\ntwo\n');
    expect(git(t.checkout, 'rev-parse', 'HEAD')).toBe(git(t.cloud, 'rev-parse', 'HEAD'));
    expect(git(t.checkout, 'status', '--porcelain')).toBe('');
    // No line both sides changed: nothing to look at.
    expect(t.back.cards()).toEqual({});
  });

  it('says at once that the cloud workspace cannot start, and lets the person keep working here', async () => {
    const t = await takenOver();
    await t.pool.pool.stop(t.target, 'idle');
    t.pool.pool.budgetStopped = monthStart(Date.now());
    const started = Date.now();
    await t.back.offer({ ...t.job, now: true });
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(t.back.why(t.checkout)).toContain('budget');
    expect(t.back.stuck(t.checkout)).toBe(true);
    expect(t.lead.leaderOf(t.workspaceId)).toBe('cloud');
  });

  it('keeps a copy whose commits did not come back, marked kept, and the next takeover uses it again', async () => {
    const t = await takenOver();
    // Both committed: the cloud's commits come back on a branch, and its copy stays for the rest.
    writeFileSync(join(t.cloud, 'there.txt'), 'cloud\n');
    git(t.cloud, 'add', 'there.txt');
    git(t.cloud, 'commit', '-q', '-m', 'cloud work');
    git(t.checkout, 'commit', '-q', '-am', 'Mac work');

    await t.back.offer(t.job);
    expect(t.lead.leaderOf(t.workspaceId)).toBe('mac');
    expect(Object.values(t.back.cards())[0]!.note).toContain('Both committed');
    expect(stack.host.machines.byWorkspace(t.target)).toMatchObject({ kept: expect.any(Number) });
    expect(stack.host.machines.byWorkspace(t.target)!.returned).toBeUndefined();
    await until(() => t.pool.workspaces.rows[t.target]?.kept === true, 10_000, 'kept, on every device');

    // The person starts finishing there and a merge stops on a conflict.
    git(t.cloud, 'checkout', '-q', '-b', 'side');
    writeFileSync(join(t.cloud, 'there.txt'), 'side\n');
    git(t.cloud, 'commit', '-q', '-am', 'side');
    git(t.cloud, 'checkout', '-q', 'feature');
    writeFileSync(join(t.cloud, 'there.txt'), 'feature\n');
    git(t.cloud, 'commit', '-q', '-am', 'feature');
    expect(() => git(t.cloud, 'merge', 'side')).toThrow();

    // An older copy of the same Mac workspace, as another harness would have left.
    const old = { ...stack.host.machines.byWorkspace(t.target)!, workspaceId: 'ws_0ldc0pyaaaa', machineId: 'm-old', harness: 'codex', kept: undefined };
    stack.host.machines.upsert(old);

    // The Mac drops again: the same copy takes it, with the stopped merge set aside.
    updateThread(t.chat.id, { status: 'running' });
    await t.env.pass();
    t.lead.hear({ type: 'lead-beat', boot: 'b', seq: 2, workspaces: [{ id: t.workspaceId, running: [t.chat.id], armed: 3 }] });
    t.lead.tick(6 * 60_000, true);
    await until(() => t.lead.record(t.workspaceId)?.continued === true, 60_000, 'the second takeover');
    expect(t.lead.record(t.workspaceId)!.target).toBe(t.target);
    expect(stack.host.machines.byWorkspace(t.target)!.kept).toBeUndefined();
    // Only the copy that leads takes work: the older one is refused, so nothing is sent there.
    expect(stack.host.machines.byWorkspace('ws_0ldc0pyaaaa')!.returned).toEqual(expect.any(Number));
    const op = { opId: 'old-send', kind: 'send', target: 'workspace:ws_0ldc0pyaaaa', principal: 'phone', payload: { chatId: t.chat.id, title: 'Fix it', text: 'more' } };
    expect(await t.pool.workspaces.forward('ws_0ldc0pyaaaa', { ...op, fp: opFingerprint(op), createdAt: Date.now() }, { wake: false })).toMatchObject({ state: 'refused' });
    const rows = (await t.mac.request({ type: 'mirror-list', rid: 'r', offset: 0 } as never, ['mirror-list-page'], 10_000)) as unknown as { rows: { id: string; leader: string; target?: string }[] };
    expect(rows.rows.find((r) => r.id === t.workspaceId)).toMatchObject({ leader: 'cloud', target: t.target });
    expect(existsSync(join(t.cloud, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(git(t.cloud, 'stash', 'list')).toContain('here before your Mac handed this over again');
    await until(() => t.pool.workspaces.rows[t.target]?.kept === undefined, 10_000, 'no longer kept');
  });
});
