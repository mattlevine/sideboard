import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeProjectDirName } from '../mirror/session-files.js';
import { isOrchestratorThread } from '../store/orchestrator-thread.js';
import { createEmptyThread, listThreads, readThread, updateThread, writeThread } from '../store/thread-store.js';
import { CLOUD_HEADING_PREFIX, CLOUD_TEXT_PREFIX, pendingInjectedNotices } from '../threads/injected-notices.js';
import { phoneCloudWorkspaces } from '../../../../apps/mobile/phone-cloud-view.ts';
import { bornReturns, releaseBornChats } from './born-return.js';
import { createCloudWorkspace, resumeSession, stopCloudTurn, workspaceOp, type CloudWorkspaceSpec } from './client/client-flows.js';
import { newOpId } from './client/client-outbox.js';
import { cloudLink, linkCloudChat, unlinkCloudChat } from './cloud-led.js';
import { localAdoptDeps, type AdoptDeps } from './cloud-led-adopt.js';
import { macCloudLed } from './cloud-led-mac.js';
import { leadOf } from './host/host-lead-wiring.js';
import { poolOf } from './host/host-takeover.js';
import { mirrorState } from './host/host-mirror-ops.js';
import { hashName } from './host/host-mirror-store.js';
import { queueReturned } from './lead/handback-chats.js';
import { LeadNotes, leadViews } from './lead/lead-views.js';
import { handedOver, readReturns, writeReturn } from './lead/handback-record.js';
import { MacHandback } from './lead/mac-handback.js';
import { handbackRequest } from './lead/mac-lead-wiring.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { mirrorMac } from './testing/mirror-mac.js';
import { startPool } from './testing/pool-stack.js';
import type { AgentSpawner } from './workspace/agent-spawner.js';
import { Handback } from './workspace/handback.js';
import { DirectSpawner } from './workspace/workspace-host.js';

/**
 * Work created in the cloud while the Mac was away comes to the Mac when it is
 * back (docs/system/self-hosted-cloud.md §25.3, §26.6). Real git, relay, host,
 * workspace host, Mac thread store and worktrees; a fake Fly and a stand-in
 * agent. What needs a device: the phone's sheet and a real model's turn.
 */

vi.mock('../detect/detect.js', async (actual) => ({ ...(await actual<typeof import('../detect/detect.js')>()), requireAgent: vi.fn(async () => ({ kind: 'claude', installed: true, authenticated: true })) }));

// The stand-in cloud shares this process, so the stop it makes of its chats at the end of a return would find the
// Mac's links and mark what the Mac sent as stopped. A workspace machine has none, and no test here stops on the Mac.
vi.mock('./cloud-led.js', async (actual) => ({ ...(await actual<typeof import('./cloud-led.js')>()), stopInCloud: vi.fn() }));
// The real one, so a test can stop a return part-way through.
vi.mock('./lead/handback-chats.js', async (actual) => {
  const real = await actual<typeof import('./lead/handback-chats.js')>();
  return { ...real, queueReturned: vi.fn(real.queueReturned) };
});

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const program = (name: string) => [process.execPath, '--import', tsx, fileURLToPath(new URL(`./testing/${name}.ts`, import.meta.url))];

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/**
 * The cloud's agent: commits, leaves a change and new files, keeps its session and answers. A file in `marks`
 * makes it hang (`hang`), or commit on a branch of its own (`branch`).
 */
const agent = (marks: string) => `
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const say = (line) => process.stdout.write(JSON.stringify(line) + '\\n');
const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args]);
say({ type: 'system', subtype: 'init', session_id: '${SESSION}' });
if (fs.existsSync(${JSON.stringify(join(marks, 'hang'))})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120000);
if (fs.existsSync('.git') && !fs.existsSync('committed-there.txt')) {
  if (fs.existsSync(${JSON.stringify(join(marks, 'branch'))})) git('checkout', '-q', '-b', 'agent/idea');
  fs.writeFileSync('committed-there.txt', 'by the cloud\\n');
  git('add', 'committed-there.txt');
  git('commit', '-q', '-m', 'cloud work');
  fs.writeFileSync('kept.txt', 'one\\nfrom the cloud\\n');
  fs.writeFileSync('new-there.txt', 'untracked\\n');
  fs.writeFileSync('.env.local', 'B=made there\\n');
}
const dir = path.join(process.env.HOME, '.claude', 'projects', fs.realpathSync('.').replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(dir, { recursive: true });
fs.appendFileSync(path.join(dir, '${SESSION}.jsonl'), JSON.stringify({ type: 'user', sessionId: '${SESSION}', message: { role: 'user', content: 'a cloud turn' } }) + '\\n');
say({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done in the cloud.' }] } });
say({ type: 'result', subtype: 'success', result: 'Done in the cloud.', session_id: '${SESSION}' });
`;

const ORCHESTRATION: Partial<CloudWorkspaceSpec> = { kind: 'orchestration', project: '', repo: '', branch: '', title: 'Plan it' };

const spec = (extra: Partial<CloudWorkspaceSpec> = {}): CloudWorkspaceSpec => ({ project: 'app', repo: 'owner/repo', branch: 'main', title: 'Build it', harness: 'claude', askedBy: 'person', ...extra });

/** Real git and export programs; only `claude` itself is stood in. */
function claudeStandIn(marks: string): AgentSpawner {
  const real = new DirectSpawner();
  return {
    spawn: (spec) => real.spawn(basename(spec.argv[0]!) === 'claude' ? { ...spec, argv: [process.execPath, '-e', agent(marks)] } : spec),
    killAll: () => real.killAll(),
  };
}

async function eventually(check: () => Promise<boolean> | boolean, label: string, ms = 30_000): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('work created in the cloud while the Mac was away', { timeout: 180_000 }, () => {
  let stack: CloudStack | undefined;
  let root = '';
  const closers: (() => unknown)[] = [];
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'born-return-')));
    closers.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(root, 'data'));
    vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(root, 'cloud'));
  });
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
    stack = undefined;
    vi.unstubAllEnvs();
  });

  /** A project on the Mac and on the hub, a paired phone, and a pool. */
  async function setup() {
    const hub = join(root, 'hub', 'owner', 'repo.git');
    mkdirSync(hub, { recursive: true });
    git(hub, 'init', '-q', '--bare', '-b', 'main');

    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    const env = mirrorMac(() => mac, { repoSlug: () => 'owner/repo', stored: () => listThreads() });
    closers.push(() => env.close(), () => mac.close(), () => phone.close());

    const repo = env.project('app');
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.name', 't');
    git(repo, 'config', 'user.email', 't@example.invalid');
    writeFileSync(join(repo, 'kept.txt'), 'one\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'first');
    git(repo, 'remote', 'add', 'origin', hub);
    git(repo, 'push', '-q', 'origin', 'main');

    const pool = await startPool(stack, {
      gitBase: `file://${join(root, 'hub')}/`,
      handoffArgv: program('handoff-apply-main'),
      handbackArgv: program('handback-export-main'),
      spawner: claudeStandIn(root),
      limits: { maxRunning: 8, maxCreatesPerHour: 20 },
    });
    closers.push(() => pool.close());

    const adopt: AdoptDeps = {
      projects: async () => [{ repoPath: repo, repo: 'owner/repo' }],
      create: localAdoptDeps.create,
      tab: localAdoptDeps.tab,
    };
    return { mac, phone, env, repo, hub, pool, adopt };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  /** The lid is shut, and the host has not heard the Mac for longer than it waits. */
  function lidShut(t: Setup) {
    t.mac.close();
    mirrorState(stack!.host).heard = 0;
  }

  /** The create a phone makes, with its first message; resolves once that turn ran. */
  async function createFrom(t: Setup, extra: Partial<CloudWorkspaceSpec> = {}) {
    const chatId = newOpId();
    const made = await createCloudWorkspace(t.phone, spec({ first: { chatId, opId: newOpId(), text: 'build it', title: 'Build it' }, ...extra }));
    expect(made.view).toBe('applied');
    const workspaceId = made.workspaceId!;
    await eventually(() => t.pool.hostFor(workspaceId)?.store.chat(chatId)?.turns.at(-1)?.state === 'done', 'the cloud turn');
    return { chatId, workspaceId };
  }

  /** Another chat in a cloud workspace, from the phone; resolves once its turn ran. */
  async function addChat(t: Setup, workspaceId: string, text: string) {
    const chatId = newOpId();
    const sent = await workspaceOp(t.phone, workspaceId, 'send', { chatId, text, title: text, askedBy: 'person' }, { opId: newOpId() });
    expect(sent.view).toBe('applied');
    await eventually(() => t.pool.hostFor(workspaceId)?.store.chat(chatId)?.turns.at(-1)?.state === 'done', 'the other cloud turn');
    return chatId;
  }

  /**
   * The Mac's cloud passes, with the return wired as mac-mirror-wiring.ts does it. `wait`: the Mac is
   * never heard long enough to take anything back. `before`: runs between the decision and the fetch, once.
   * `lose`: a question of that kind reaches the host, and its answer does not reach the Mac.
   */
  function macBack(t: Setup, adopt: AdoptDeps = t.adopt, { wait = false, before, lose, unsent }: { wait?: boolean; before?: () => Promise<unknown>; lose?: string; unsent?: string } = {}) {
    const jobs: Parameters<MacHandback['offer']>[0][] = [];
    const ask = handbackRequest(() => t.mac);
    const offered: string[] = [];
    let offering = Promise.resolve();
    let first = before;
    const released = vi.fn();
    const back = new MacHandback({
      returned: (ids) => t.env.mirror.resend(ids),
      dir: () => t.env.settingsDir,
      request: async (command, types, ms) => {
        // `unsent`: this one never reaches the host.
        if (command.type === unsent) throw new Error('this Mac dropped');
        const reply = await ask(command, types, ms);
        if (command.type === lose) throw new Error('the reply was lost');
        return reply;
      },
      configHome: () => join(t.env.dir, 'claude'),
      turnRunning: () => false,
      audit: () => undefined,
      changed: () => undefined,
      released,
    });
    const offer = (job: Parameters<MacHandback['offer']>[0]) => {
      offered.push(job.workspaceId);
      jobs.push(job);
      const hook = first;
      first = undefined;
      return (offering = (async () => (await hook?.(), await back.offer(job)))());
    };
    const returns = bornReturns({ offer, recover: () => back.recover(), returnAfterMs: wait ? 3_600_000 : 0 });
    const led = macCloudLed({ client: () => t.mac, adopt, returns, handedOver: (id, gone) => handedOver(t.env.settingsDir, id, gone) });
    closers.push(() => led.stop());
    const pass = async () => {
      await resumeSession(t.mac);
      await t.mac.catchUp();
      await led.pass();
    };
    return { back, led, pass, offered, jobs, released, settled: () => offering };
  }

  const row = (workspaceId: string) => stack!.host.machines.byWorkspace(workspaceId)!;

  it('comes to the Mac with its commit, files, session and messages, runs there as a local chat, and the next takeover reuses the workspace', async () => {
    const t = await setup();
    lidShut(t);
    const { chatId, workspaceId } = await createFrom(t);
    expect(row(workspaceId).forMac).toBe(true);
    const cloud = join(t.pool.volumeFor(workspaceId)!, 'checkout');
    const cloudHead = git(cloud, 'rev-parse', 'HEAD');
    // Others pushed since the cloud cloned: the Mac still counts from where the cloud did.
    writeFileSync(join(t.repo, 'by-others.txt'), 'pushed since\n');
    git(t.repo, 'add', 'by-others.txt');
    git(t.repo, 'commit', '-q', '-m', 'by others');
    git(t.repo, 'push', '-q', 'origin', 'main');

    const m = macBack(t);
    await eventually(async () => (await m.pass(), readThread(chatId) !== null && cloudLink(chatId) === null), 'the return');

    // The same chat, under the id the cloud gave it, now this Mac's own.
    const thread = readThread(chatId)!;
    const checkout = thread.worktreePath;
    expect(git(checkout, 'rev-parse', 'HEAD')).toBe(cloudHead);
    expect(git(checkout, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(thread.branchName);
    expect(thread.branchName).not.toBe('main');
    expect(readFileSync(join(checkout, 'committed-there.txt'), 'utf8')).toBe('by the cloud\n');
    expect(readFileSync(join(checkout, 'kept.txt'), 'utf8')).toBe('one\nfrom the cloud\n');
    expect(readFileSync(join(checkout, 'new-there.txt'), 'utf8')).toBe('untracked\n');
    expect(existsSync(join(checkout, 'by-others.txt'))).toBe(false);
    expect(thread.status).toBe('idle');
    expect(thread.sessionId).toBe(SESSION);
    const session = join(t.env.dir, 'claude', 'projects', claudeProjectDirName(realpathSync(checkout)), `${SESSION}.jsonl`);
    expect(readFileSync(session, 'utf8')).toContain('a cloud turn');
    const said = thread.messages.map((msg) => msg.text);
    expect(said[0]!.startsWith(CLOUD_HEADING_PREFIX)).toBe(true);
    expect(said.filter((text) => text === 'build it')).toHaveLength(1);
    // Nothing of a returned workspace chat is put into its next turn: the cloud's heading is shown, told to no turn.
    expect(pendingInjectedNotices([...thread.messages, { role: 'user', text: 'go on' }])).toEqual([]);
    expect(said.filter((text) => text.includes('Done in the cloud.'))).toHaveLength(1);
    expect(listThreads().filter((other) => other.worktreePath === checkout)).toHaveLength(1);
    expect(m.released).toHaveBeenCalled();

    // Env files are held for the person's yes, as in F11.
    expect(existsSync(join(checkout, '.env.local'))).toBe(false);
    expect(Object.values(m.back.cards())[0]).toMatchObject({ release: true, env: ['.env.local'] });
    await m.back.release(checkout);
    expect(readFileSync(join(checkout, '.env.local'), 'utf8')).toBe('B=made there\n');

    // The cloud copy is stopped and kept, and no later pass makes another chat of it.
    expect(row(workspaceId)).toMatchObject({ returned: expect.any(Number) });
    expect(row(workspaceId).takenFrom).toMatch(/^[0-9a-f]{32}$/);
    await m.pass();
    expect(listThreads()).toHaveLength(1);
    expect(m.offered).toEqual([workspaceId]);

    // The Mac goes away with a turn running: the takeover uses the same cloud workspace.
    updateThread(chatId, { status: 'running' });
    await resumeSession(t.mac);
    await t.env.pass();
    const lead = leadOf(stack!.host);
    const mirrorId = mirrorState(stack!.host).mirror.directory().workspaces[0]!.id;
    expect(row(workspaceId).takenFrom).toBe(hashName(mirrorId));
    lead.hear({ type: 'lead-beat', boot: 'b', seq: 1, workspaces: [{ id: mirrorId, running: [chatId], armed: 1 }] });
    lead.tick(6 * 60_000, true);
    await until(() => lead.record(mirrorId)?.continued === true, 60_000, 'the takeover');
    expect(lead.record(mirrorId)!.target).toBe(workspaceId);
    expect(row(workspaceId).forMac).toBeFalsy();
    expect(row(workspaceId).returned).toBeFalsy();
  });

  it('brings an orchestration chat over with its session, to run here, and labels what was read there', async () => {
    const t = await setup();
    lidShut(t);
    const { chatId, workspaceId } = await createFrom(t, ORCHESTRATION);
    expect(row(workspaceId)).toMatchObject({ kind: 'orchestration', forMac: true });

    const m = macBack(t, { ...t.adopt, orchestration: localAdoptDeps.orchestration! });
    await eventually(async () => (await m.pass(), readThread(chatId) !== null && cloudLink(chatId) === null), 'the return');

    const thread = readThread(chatId)!;
    expect(isOrchestratorThread(thread)).toBe(true);
    expect(thread.status).toBe('idle');
    expect(thread.sessionId).toBe(SESSION);
    const session = join(t.env.dir, 'claude', 'projects', claudeProjectDirName(realpathSync(thread.worktreePath)), `${SESSION}.jsonl`);
    expect(readFileSync(session, 'utf8')).toContain('a cloud turn');
    const said = thread.messages.map((msg) => msg.text);
    expect(said[0]!.startsWith(CLOUD_HEADING_PREFIX)).toBe(true);
    expect(said.filter((text) => text.includes('Done in the cloud.'))).toHaveLength(1);
    // The next turn here has a shell, and is told where the history came from.
    const told = pendingInjectedNotices([...thread.messages, { role: 'user', text: 'go on' }]);
    expect(told).toEqual([expect.stringContaining(CLOUD_TEXT_PREFIX)]);
    expect(Object.values(m.back.cards())).toEqual([]);
    expect(row(workspaceId)).toMatchObject({ returned: expect.any(Number) });
    expect(row(workspaceId).takenFrom).toBeUndefined();
    await m.pass();
    expect(listThreads()).toHaveLength(1);
  });

  it('queues on the Mac what was still on its way to the cloud, and says what never got there', async () => {
    const thread = createEmptyThread({ title: 'Build it', sourceType: 'branch', sourceRef: 'main', branchName: 'x', worktreePath: join(root, 'x'), repoPath: join(root, 'repo'), agent: 'claude' });
    const at = '2026-12-28T10:00:00.000Z';
    writeThread({ ...thread, messages: [{ role: 'user', text: 'build it', ts: at }, { role: 'user', text: 'one more', ts: '2026-12-28T10:01:00.000Z' }] });
    linkCloudChat(thread.id, {
      workspaceId: 'ws_1',
      chatId: thread.id,
      startedBy: 'person',
      outgoing: [
        { opId: 'a', text: 'one more', ts: '2026-12-28T10:01:00.000Z', askedBy: 'person', state: 'waiting', after: 1 },
        { opId: 'b', text: 'never arrived', ts: '2026-12-28T10:02:00.000Z', askedBy: 'person', state: 'failed', after: 2 },
      ],
    });
    releaseBornChats('ws_1');
    const after = readThread(thread.id)!;
    expect(cloudLink(thread.id)).toBeNull();
    expect(after.queue).toEqual(['one more']);
    expect(after.queuePerson).toEqual([true]);
    expect(after.status).toBe('queued');
    expect(after.messages.map((m) => m.text)).toEqual([expect.stringContaining(CLOUD_HEADING_PREFIX), 'build it', expect.stringContaining('never arrived')]);
    // Done again after a crash, it adds nothing.
    releaseBornChats('ws_1');
    expect(readThread(thread.id)!.queue).toEqual(['one more']);
  });

  /**
   * A message from the phone into a chat the workspace has. Not for one this Mac has linked: the stand-in cloud
   * shares this process, so it would read the Mac's link and send it on rather than run it.
   */
  async function sendThere(t: Setup, workspaceId: string, chatId: string, text: string) {
    expect((await workspaceOp(t.phone, workspaceId, 'send', { chatId, text, askedBy: 'person' }, { opId: newOpId() })).view).toBe('applied');
  }
  const turnThere = (t: Setup, workspaceId: string, chatId: string) => t.pool.hostFor(workspaceId)!.store.chat(chatId)!.turns.at(-1)!;

  /** The Mac's own record of a message it sent into a cloud-run chat, as it stands until the transcript shows it. */
  function sentFromHere(chatId: string, text: string, state: 'sending' | 'sent') {
    const link = cloudLink(chatId)!;
    const { messages } = readThread(chatId)!;
    const at = messages.findIndex((m) => m.text === text);
    const ts = at < 0 ? new Date().toISOString() : messages[at]!.ts;
    if (at < 0) updateThread(chatId, { messages: [...messages, { role: 'user', text, ts }] });
    linkCloudChat(chatId, { ...link, outgoing: [...(link.outgoing ?? []), { opId: newOpId(), text, ts, askedBy: 'person', state, after: at < 0 ? messages.length : at }] });
  }

  const local = (chatId: string) => readThread(chatId) !== null && cloudLink(chatId) === null;
  const said = (chatId: string) => readThread(chatId)!.messages.map((msg) => msg.text);

  it('does not queue again a message the cloud ran before its receipt came back', async () => {
    const t = await setup();
    lidShut(t);
    const { chatId, workspaceId } = await createFrom(t);
    await sendThere(t, workspaceId, chatId, 'one more');
    await eventually(() => t.pool.hostFor(workspaceId)!.store.chat(chatId)!.turns.length === 2 && turnThere(t, workspaceId, chatId).state === 'done', 'the second turn');

    // The Mac's own record of it: sent from here, and the cloud's receipt not back yet.
    const m = macBack(t, t.adopt, { before: async () => sentFromHere(chatId, 'one more', 'sending') });
    await eventually(async () => (await m.pass(), m.offered.length > 0), 'the return');
    await m.settled();
    expect(cloudLink(chatId)).toBeNull();
    expect(readThread(chatId)).toMatchObject({ queue: [], status: 'idle' });
    expect(said(chatId).filter((text) => text === 'one more')).toHaveLength(1);
  });

  /** A chat stopped in the cloud in the middle of a turn, with a message from the phone waiting behind. */
  async function stoppedWithQueue(t: Setup) {
    lidShut(t);
    const made = await createFrom(t);
    const { chatId, workspaceId } = made;
    writeFileSync(join(root, 'hang'), '');
    await sendThere(t, workspaceId, chatId, 'take your time');
    await eventually(() => turnThere(t, workspaceId, chatId).state === 'running', 'the turn that hangs');
    await sendThere(t, workspaceId, chatId, 'and then this');
    await stopCloudTurn(t.phone, workspaceId, chatId, turnThere(t, workspaceId, chatId).turnId);
    await eventually(() => turnThere(t, workspaceId, chatId).state === 'stopped', 'the stop');
    rmSync(join(root, 'hang'));
    return made;
  }

  /** What `stoppedWithQueue` must look like on the Mac, however the return got there. */
  const arrivedAsStopped = (chatId: string) => {
    expect(readThread(chatId)).toMatchObject({ status: 'stopped', queue: ['and then this'] });
    expect(said(chatId)[0]!.startsWith(CLOUD_HEADING_PREFIX)).toBe(true);
  };

  /** The workspace takes the Mac's word once and empties its queue; its answer never reaches the host. */
  function loseWorkspaceAnswer(): () => boolean {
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
    return () => lost;
  }

  /** A first try whose last answer is lost, after the host recorded the return. */
  async function recordedUnheard(t: Setup, workspaceId: string) {
    const first = macBack(t, t.adopt, { lose: 'lead-done' });
    await eventually(async () => (await first.pass(), first.offered.length > 0), 'the return');
    await first.settled();
    expect(row(workspaceId).returned).toEqual(expect.any(Number));
    first.led.stop();
  }

  it('keeps what waited there when the cloud’s word that it is recorded is lost on the way to the host', async () => {
    const t = await setup();
    const { chatId, workspaceId } = await stoppedWithQueue(t);
    const lost = loseWorkspaceAnswer();

    const first = macBack(t);
    await eventually(async () => (await first.pass(), first.offered.length > 0), 'the first try');
    await first.settled();
    expect(lost()).toBe(true);
    expect(row(workspaceId).returned).toBeUndefined();
    first.led.stop();

    const again = macBack(t);
    await eventually(async () => (await again.pass(), local(chatId)), 'the return');
    arrivedAsStopped(chatId);
  });

  it('holds what an unrecorded return took from the queue when the chat ran on there before the retry', async () => {
    const t = await setup();
    const { chatId, workspaceId } = await stoppedWithQueue(t);
    loseWorkspaceAnswer();
    const first = macBack(t);
    await eventually(async () => (await first.pass(), first.offered.length > 0), 'the first try');
    await first.settled();
    first.led.stop();

    // From the phone, before the Mac asks again. (The link is set aside: see `sendThere`.)
    const link = cloudLink(chatId)!;
    unlinkCloudChat(chatId);
    await sendThere(t, workspaceId, chatId, 'never mind that');
    await eventually(() => turnThere(t, workspaceId, chatId).state === 'done', 'the newer turn');
    linkCloudChat(chatId, link);

    const again = macBack(t);
    await eventually(async () => (await again.pass(), local(chatId)), 'the return');
    arrivedAsStopped(chatId);
  });

  it('says why a return keeps failing, and reads the cloud’s pages again when the host still has the work', async () => {
    const t = await setup();
    lidShut(t);
    const { chatId, workspaceId } = await createFrom(t);
    // The Mac asks for the return to be recorded, and the word never gets there.
    const first = macBack(t, t.adopt, { unsent: 'lead-done' });
    await eventually(async () => (await first.pass(), first.offered.length > 0), 'the first try');
    await first.settled();
    first.led.stop();
    expect(handedOver(t.env.settingsDir, workspaceId)).toBe(true);

    // What no retry can fix: the cloud has lost where it was cloned from.
    rmSync(join(t.pool.volumeFor(workspaceId)!, 'store', 'cloned.json'));
    const again = macBack(t);
    await eventually(async () => (await again.pass(), again.offered.length > 0), 'the next try');
    await again.settled();
    expect(handedOver(t.env.settingsDir, workspaceId)).toBe(false);
    const banner = () => leadViews(t.env.settingsDir, 0, new LeadNotes(Date.now), again.back);
    // Once may pass by itself.
    expect(banner()).toEqual([]);
    await again.back.offer(again.jobs[0]!);
    expect(banner()).toEqual([
      { path: readThread(chatId)!.worktreePath, state: 'cloud', at: null, pending: true, born: true, note: expect.stringContaining('no record of where it was cloned from') },
    ]);
  });

  it('does not let a stopped copy’s saved page restart what the host recorded without the Mac hearing', async () => {
    const t = await setup();
    const { chatId, workspaceId } = await stoppedWithQueue(t);
    await recordedUnheard(t, workspaceId);

    const again = macBack(t);
    await eventually(async () => (await again.pass(), local(chatId)), 'the return');
    arrivedAsStopped(chatId);
  });

  // What another takeover does with a copy whose work went back (host-takeover.ts).
  it.each([
    ['removes the cloud copy for room', async (workspaceId: string) => {
      const attached = poolOf(stack!.host)!;
      await attached.pool.destroyWorkspace(workspaceId, 'another takeover needs the room');
      attached.workspaces.journalRow(workspaceId, { final: true }, 'archived');
    }],
    ['reuses the cloud copy', async (workspaceId: string) => {
      poolOf(stack!.host)!.workspaces.journalRow(workspaceId, { returned: false, forMac: false });
      stack!.host.machines.update(workspaceId, { returned: undefined, forMac: undefined, takenOver: true });
    }],
  ])('finishes a return the host recorded unheard when another takeover %s before the Mac asks again', async (_what, takeIt) => {
    const t = await setup();
    const { chatId, workspaceId } = await stoppedWithQueue(t);
    await recordedUnheard(t, workspaceId);
    await takeIt(workspaceId);
    await eventually(async () => {
      await t.mac.catchUp();
      const there = t.mac.state.rows?.[workspaceId];
      return there?.lifecycle === 'archived' || there?.forMac !== true;
    }, 'the Mac to hear of it');

    const again = macBack(t);
    await eventually(async () => (await again.pass(), local(chatId)), 'the return');
    arrivedAsStopped(chatId);
  });

  it('keeps a stopped chat stopped, so what was queued behind waits for the next send', async () => {
    const t = await setup();
    const { chatId } = await stoppedWithQueue(t);

    // The queued one is this Mac's own send too: taken there, not run.
    const m = macBack(t, t.adopt, { before: async () => sentFromHere(chatId, 'and then this', 'sent') });
    await eventually(async () => (await m.pass(), m.offered.length > 0), 'the return');
    await m.settled();
    expect(cloudLink(chatId)).toBeNull();
    expect(readThread(chatId)).toMatchObject({ status: 'stopped', queue: ['and then this'], stop: { kind: 'stop' } });
    expect(said(chatId)).not.toContain('and then this');
  });

  it.each([
    ['nothing has woken it since', 'asleep'],
    ['something else woke it', 'woken'],
    ['the host was not running when it died', 'started'],
    ['it was started again and its workspace never connected', 'starting'],
  ])('brings back a chat whose cloud machine died mid-turn, stopped, when %s', async (_name, then) => {
    const t = await setup();
    lidShut(t);
    const { chatId, workspaceId } = await createFrom(t);
    writeFileSync(join(root, 'hang'), '');
    const send = (text: string) => workspaceOp(t.phone, workspaceId, 'send', { chatId, text, title: 'Build it', askedBy: 'person' }, { opId: newOpId() });
    await send('go on');
    await eventually(() => t.pool.hostFor(workspaceId)?.store.chat(chatId)?.turns.at(-1)?.state === 'running', 'the second turn');
    await send('and then this');
    // The disk as it was mid-turn: a machine that dies says nothing more.
    const volume = t.pool.volumeFor(workspaceId)!;
    const atDeath = join(root, 'at-death');
    cpSync(volume, atDeath, { recursive: true });
    await t.pool.fly.selfStop(t.pool.app, row(workspaceId).machineId!);
    rmSync(volume, { recursive: true, force: true });
    cpSync(atDeath, volume, { recursive: true });
    rmSync(join(root, 'hang'));
    await eventually(() => row(workspaceId).state === 'stopped', 'the host to see it gone');
    // Whatever wakes it boots it: the turn it died in is over, and the host has to hear that.
    if (then === 'woken') expect(await t.pool.pool.wake(workspaceId)).toBe(true);
    // The row reads as on and no channel of it will ever close: Fly is what says it is off.
    if (then === 'started' || then === 'starting') {
      stack!.host.machines.update(workspaceId, { state: then });
      await t.pool.pool.meter();
    }

    const m = macBack(t);
    await eventually(async () => (await m.pass(), readThread(chatId) !== null && cloudLink(chatId) === null), 'the return');

    expect(readThread(chatId)).toMatchObject({ status: 'stopped', queue: ['and then this'] });
    // Nothing ran by itself, there or here.
    expect(t.pool.hostFor(workspaceId)?.store.chat(chatId)?.turns.map((turn) => turn.state) ?? []).not.toContain('running');
  });

  it('leaves a tab archived on the Mac archived when its history comes back', async () => {
    const t = await setup();
    lidShut(t);
    const { chatId, workspaceId } = await createFrom(t);
    const idle = macBack(t, t.adopt, { wait: true });
    await eventually(async () => (await idle.pass(), cloudLink(chatId) !== null), 'the first chat');
    const second = await addChat(t, workspaceId, 'and this');
    await eventually(async () => (await idle.pass(), cloudLink(second) !== null), 'the second chat');
    updateThread(second, { status: 'archived' });

    const m = macBack(t);
    await eventually(async () => (await m.pass(), local(chatId) && cloudLink(second) === null), 'the return');
    expect(readThread(second)!.status).toBe('archived');
    expect(said(second)).toContain('and this');
  });

  it('names the branch the cloud’s agent made on every tab of the checkout', async () => {
    const t = await setup();
    writeFileSync(join(root, 'branch'), '');
    lidShut(t);
    const { chatId, workspaceId } = await createFrom(t);
    const second = await addChat(t, workspaceId, 'and this');
    const m = macBack(t);
    await eventually(async () => (await m.pass(), local(chatId) && local(second)), 'the return');
    expect(git(readThread(chatId)!.worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('agent/idea');
    expect([chatId, second].map((id) => readThread(id)!.branchName)).toEqual(['agent/idea', 'agent/idea']);
  });

  it('takes on a chat added after the first was, and brings both back', async () => {
    const t = await setup();
    lidShut(t);
    const { chatId, workspaceId } = await createFrom(t);
    const idle = macBack(t, t.adopt, { wait: true });
    await eventually(async () => (await idle.pass(), cloudLink(chatId) !== null), 'the first chat');

    const second = await addChat(t, workspaceId, 'and this');
    await eventually(async () => (await idle.pass(), cloudLink(second) !== null), 'the second chat');

    const m = macBack(t);
    await eventually(async () => (await m.pass(), local(chatId) && local(second)), 'the return');
    expect(readThread(second)!.worktreePath).toBe(readThread(chatId)!.worktreePath);
    expect(said(second)).toContain('and this');
    expect(listThreads()).toHaveLength(2);
  });

  it('takes nothing while the package holds a chat this Mac has not taken on yet', async () => {
    const t = await setup();
    lidShut(t);
    const { chatId, workspaceId } = await createFrom(t);
    let second = '';
    // Made after the Mac decided to take the work, and finished before the cloud packed it.
    const m = macBack(t, t.adopt, { before: async () => (second = await addChat(t, workspaceId, 'just now')) });
    await eventually(async () => (await m.pass(), m.offered.length > 0), 'the first try');
    await m.settled();
    expect(row(workspaceId).returned).toBeUndefined();
    expect(cloudLink(chatId)).not.toBeNull();
    expect(listThreads()).toHaveLength(1);

    // Tried again (a new pass counter stands in for the minute's wait).
    const again = macBack(t);
    await eventually(async () => (await again.pass(), local(chatId) && local(second)), 'the return');
    expect(said(second)).toContain('just now');
    expect(row(workspaceId).returned).toEqual(expect.any(Number));
  });

  it('brings over every orchestration chat, one added late too, and the phone stops listing the cloud copy', async () => {
    const t = await setup();
    lidShut(t);
    const { chatId, workspaceId } = await createFrom(t, ORCHESTRATION);
    const adopt = { ...t.adopt, orchestration: localAdoptDeps.orchestration! };
    const idle = macBack(t, adopt, { wait: true });
    await eventually(async () => (await idle.pass(), cloudLink(chatId) !== null), 'the first chat');
    const second = await addChat(t, workspaceId, 'and this');

    let third = '';
    const m = macBack(t, adopt, { before: async () => (third = await addChat(t, workspaceId, 'just now')) });
    await eventually(async () => (await m.pass(), m.offered.length > 0), 'the first try');
    await m.settled();
    expect(row(workspaceId).returned).toBeUndefined();

    const again = macBack(t, adopt);
    await eventually(async () => (await again.pass(), local(chatId) && local(second) && local(third)), 'the return');
    for (const id of [chatId, second, third]) expect(said(id).at(-1)).toContain(CLOUD_TEXT_PREFIX);
    await resumeSession(t.phone);
    await t.phone.catchUp();
    expect(phoneCloudWorkspaces(t.phone.state.rows ?? {}).map((w) => w.id)).not.toContain(workspaceId);
  });

  it.each([
    ['a workspace chat', {}, CLOUD_HEADING_PREFIX],
    ['an orchestration chat', ORCHESTRATION, CLOUD_TEXT_PREFIX],
  ])('keeps the returned record of %s when a transcript page read before the return arrives after it', async (_kind, extra, label) => {
    const t = await setup();
    lidShut(t);
    const { chatId, workspaceId } = await createFrom(t, extra);
    const adopt = { ...t.adopt, orchestration: localAdoptDeps.orchestration! };
    const idle = macBack(t, adopt, { wait: true });
    await eventually(async () => (await idle.pass(), (readThread(chatId)?.messages.length ?? 0) > 0), 'the transcript');

    const request = t.mac.request.bind(t.mac);
    let asked = false;
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    vi.spyOn(t.mac, 'request').mockImplementation(async (...args: Parameters<typeof request>) => {
      const got = await request(...args);
      if ((args[0] as { type?: string }).type === 'workspace-page') await ((asked = true), held);
      return got;
    });
    // A fresh view of what was read, so this pass reads the page again.
    const late = macBack(t, adopt, { wait: true });
    const passing = late.pass();
    await eventually(() => asked, 'the page read');
    releaseBornChats(workspaceId);
    const returned = readThread(chatId)!.messages;
    expect(returned.some((msg) => msg.text.startsWith(label))).toBe(true);
    answer();
    await passing;
    expect(readThread(chatId)!.messages).toEqual(returned);
  });

  it('finishes a return the app quit in the middle of, though no chat is linked any more', async () => {
    const t = await setup();
    lidShut(t);
    const { chatId } = await createFrom(t);
    vi.mocked(queueReturned).mockImplementationOnce(() => {
      throw new Error('the app quit here');
    });
    const m = macBack(t);
    await eventually(async () => (await m.pass(), m.offered.length > 0), 'the return');
    await m.settled();
    expect(cloudLink(chatId)).toBeNull();
    const [key, record] = Object.entries(readReturns(t.env.settingsDir))[0]!;
    expect(record.accepted).toBe(true);
    // As one that came back with a message still waiting in the cloud.
    writeReturn(t.env.settingsDir, key, { ...record, queued: [{ chatId, texts: ['waiting there'] }] });

    const restarted = macBack(t);
    await restarted.pass();
    await eventually(() => Object.keys(readReturns(t.env.settingsDir)).length === 0, 'the record finished');
    expect(readThread(chatId)!.queue).toEqual(['waiting there']);
    expect(Object.values(restarted.back.cards())[0]).toMatchObject({ env: ['.env.local'] });
    expect(restarted.released).toHaveBeenCalled();
  });

  it('marks only what a person asked another device for while the Mac was off', async () => {
    const t = await setup();
    // The Mac is on: a create made in the cloud on purpose.
    const on = await createFrom(t);
    expect(row(on.workspaceId).forMac).toBeUndefined();
    // The Mac itself asked (an agent's `host: "cloud"`).
    const own = await createCloudWorkspace(t.mac, spec({ askedBy: 'person', title: 'From the Mac' }));
    expect(row(own.workspaceId!).forMac).toBeUndefined();
    // Asked by an assistant while the Mac is off.
    lidShut(t);
    const assistant = await createCloudWorkspace(t.phone, spec({ askedBy: 'assistant', title: 'From an assistant' }));
    expect(assistant.view).toBe('applied');
    expect(row(assistant.workspaceId!).forMac).toBeUndefined();
    // And a device cannot mark its own.
    await resumeSession(t.mac);
    const forged = await createCloudWorkspace(t.phone, spec({ title: 'Forged', forMac: true } as Partial<CloudWorkspaceSpec>));
    expect(row(forged.workspaceId!).forMac).toBeUndefined();

    const m = macBack(t);
    await m.pass();
    await m.pass();
    expect(m.offered).toEqual([]);
    expect(row(on.workspaceId).returned).toBeUndefined();
    expect(cloudLink(listThreads().find((thread) => cloudLink(thread.id)?.chatId === on.chatId)!.id)).not.toBeNull();
  });

  it('leaves in the cloud what an earlier Sideboard adopted under its own ids', async () => {
    const t = await setup();
    lidShut(t);
    const { chatId, workspaceId } = await createFrom(t);
    // As that build made them: ids of its own.
    const m = macBack(t, {
      ...t.adopt,
      create: ({ id: _id, ...input }) => localAdoptDeps.create(input),
    });
    await m.pass();
    await m.pass();
    expect(listThreads().map((thread) => cloudLink(thread.id)?.chatId)).toEqual([chatId]);
    expect(listThreads()[0]!.id).not.toBe(chatId);
    expect(m.offered).toEqual([]);
    expect(row(workspaceId).returned).toBeUndefined();
  });
});
