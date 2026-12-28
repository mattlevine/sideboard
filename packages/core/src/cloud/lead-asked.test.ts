import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claudeProjectDirName } from '../mirror/session-files.js';
import { listThreads, readThread, updateThread, writeThread } from '../store/thread-store.js';
import { removeClient } from './client/client-flows.js';
import { enqueue, sendOp } from './client/client-outbox.js';
import { queueForMac, readQueue } from './client/queue-client.js';
import { claimAsked, deliverAsked } from './host/host-asked.js';
import type { CloudChats } from './workspace/cloud-chats.js';
import { HostLead, type LeadFile } from './host/host-lead.js';
import { leadOf } from './host/host-lead-wiring.js';
import { macOnline, mirrorState } from './host/host-mirror-ops.js';
import { queued, saveQueued } from './host/host-queue.js';
import { hostTakeover, OVER_GRANTS, poolOf } from './host/host-takeover.js';
import { LEAD_TIMES } from './lead/wire.js';
import { planQuestionsSignature } from '../plan/ask-user.js';
import { MacHandback, type HandbackIO } from './lead/mac-handback.js';
import { allowIdleCopies } from './mac-mirror-settings.js';
import { handbackRequest } from './lead/mac-lead-wiring.js';
import { MacQueue } from './mac-queue.js';
import { questionBinding, signQueuedMessage, type QueuedMessage } from './queued-wire.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { agentMessage, mirrorMac, userMessage } from './testing/mirror-mac.js';
import { startPool } from './testing/pool-stack.js';

/**
 * A message to an idle chat while the Mac is away (docs/system/self-hosted-cloud.md
 * §25.3): the cloud takes the workspace over and runs it once. Real git, relay,
 * host, workspace host and phone session; a fake Fly; a stand-in agent.
 */

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const program = (name: string) => [process.execPath, '--import', tsx, fileURLToPath(new URL(`./testing/${name}.ts`, import.meta.url))];

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

describe('a message to an idle chat while the Mac is away', { timeout: 120_000 }, () => {
  let stack: CloudStack;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
    vi.unstubAllEnvs();
  });

  const QUESTIONS = [{ question: 'How many?', options: [{ label: 'Four' }, { label: 'Five' }] }];
  const ASKED_AT = '2026-12-25T10:02:00.000Z';

  /**
   * A Mac workspace with a finished turn and an edit not on GitHub, copied to the host.
   * `asks`: the turn ended on a question. `mixed`: that chat has Full autonomy, and a second one there has Default.
   */
  async function setup({ asks = false, mixed = false } = {}) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'lead-asked-')));
    closers.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const hub = join(root, 'hub', 'owner', 'repo.git');
    mkdirSync(hub, { recursive: true });
    git(hub, 'init', '-q', '--bare', '-b', 'main');

    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    const env = mirrorMac(() => mac, { repoSlug: () => 'owner/repo', stored: () => listThreads() });
    closers.push(() => env.close(), () => mac.close(), () => phone.close());
    // The person's yes to copying idle workspaces, which mirroring alone does not say.
    allowIdleCopies(env.settingsDir, 'host-1', true);

    const repo = env.project('app');
    git(repo, 'init', '-q', '-b', 'main');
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

    const chat = env.chat(repo, { title: 'Fix it', worktreePath: checkout, branchName: 'feature', sessionId: SESSION, ...(mixed ? { autonomy: 'full' as const } : {}) });
    const second = mixed ? env.chat(repo, { title: 'Look only', worktreePath: checkout, branchName: 'feature' }) : null;
    if (second) writeThread(second);
    env.say(chat, userMessage('fix the thing'), agentMessage('Done.'));
    if (asks) env.say(chat, { role: 'agent', text: '', ts: ASKED_AT, parts: [{ type: 'tool', id: 'q1', name: 'ask_user', input: { questions: QUESTIONS }, status: 'done' }] } as never);
    writeThread(chat);
    const sessionDir = join(env.dir, 'claude', 'projects', claudeProjectDirName(realpathSync(checkout)));
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, `${SESSION}.jsonl`), `${JSON.stringify({ type: 'user', sessionId: SESSION, message: { role: 'user', content: 'fix the thing' } })}\n`);

    const pool = await startPool(stack, { gitBase: `file://${join(root, 'hub')}/`, handoffArgv: program('handoff-apply-main'), handbackArgv: program('handback-export-main') });
    closers.push(() => pool.close());
    await env.pass();

    const lead = leadOf(stack.host);
    const workspaceId = mirrorState(stack.host).mirror.directory().workspaces[0]!.id;
    let seq = 0;
    const beat = (ready = true) => lead.hear({ type: 'lead-beat', boot: 'b', seq: ++seq, workspaces: [{ id: workspaceId, running: [], armed: 1, ...(ready ? { ready: true } : {}) }] });
    /** The Mac's own run of what waits for it. */
    const macRan: string[] = [];
    let macFails = false;
    const macQueue = () =>
      new MacQueue({
        dir: () => env.settingsDir,
        client: () => mac,
        send: async (_thread, text) => {
          if (macFails) throw new Error('could not keep it');
          macRan.push(text);
        },
        changed: () => undefined,
      });
    const say = (text: string, ask?: string, chatId = chat.id) => queueForMac(phone, { chatId, text, ...(ask ? { ask } : {}) });
    const sent = async (text: string) => (await readQueue(phone)).find((i) => i.message.text === text)!;
    const away = () => lead.tick(6 * 60_000, true);
    /** The Mac's connection ends: the host says why of a waiting message only then. */
    const lidShut = async () => {
      mac.close();
      await until(() => !macOnline(stack.host), 5000, 'the Mac gone');
    };
    /** The takeover, then the tick that sends what waits. */
    const start = async () => {
      away();
      await until(() => lead.record(workspaceId)?.continued === true, 60_000, 'the takeover');
      const target = lead.record(workspaceId)!.target!;
      return { target, host: pool.hostFor(target)!, cloud: join(pool.volumeFor(target)!, 'checkout') };
    };
    const deliver = () => lead.tick(1000, true);
    const delivered = async (text: string) => {
      for (let i = 0; i < 200; i++) {
        if ((await sent(text)).state === 'delivered') return;
        deliver();
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`never delivered: ${JSON.stringify(await sent(text))}`);
    };
    return { mac, phone, env, checkout, chat, second, pool, lead, workspaceId, beat, say, sent, away, lidShut, start, deliver, delivered, macQueue, macRan, macFail: () => (macFails = true) };
  }

  const userSaid = (host: { store: { messages(id: string): { role: string; text: string }[] } }, chatId: string) =>
    host.store.messages(chatId).filter((m) => m.role === 'user').map((m) => m.text);

  it('starts it in the cloud with the Mac’s files, runs it once, and returns it to the Mac', async () => {
    const t = await setup();
    t.beat();
    await t.say('ship it');
    // Not yet: the Mac has only just been quiet.
    t.lead.tick(4 * 60_000, true);
    expect(t.lead.record(t.workspaceId)).toMatchObject({ leader: 'mac', ready: true });
    expect(stack.host.machines.all()).toHaveLength(0);

    const { target, host, cloud } = await t.start();
    expect(readFileSync(join(cloud, 'kept.txt'), 'utf8')).toBe('one\ntwo\n');
    // Back while the cloud is starting on it: the Mac is not given it.
    await t.macQueue().drain();
    expect(t.macRan).toEqual([]);

    await t.delivered('ship it');
    await until(() => host.store.chat(t.chat.id)?.turns.some((turn) => turn.state === 'done') === true, 20_000, 'the cloud turn');
    // Only the person's message: nothing is told to go on, as nothing was cut off.
    expect(userSaid(host, t.chat.id)).toEqual(['fix the thing', 'ship it']);
    expect(await t.sent('ship it')).toMatchObject({ state: 'delivered', by: 'cloud' });

    // More of the same later, as after a lost answer or a restart of the cloud host.
    for (let i = 0; i < 3; i++) t.deliver();
    await t.macQueue().drain();
    saveQueued(stack.host, queued(stack.host).map((i) => ({ ...i, state: 'waiting' as const, tried: true as const })));
    expect(await deliverAsked(stack.host, t.workspaceId, target, () => true)).toBe(true);
    expect(userSaid(host, t.chat.id)).toEqual(['fix the thing', 'ship it']);
    expect(t.macRan).toEqual([]);

    // A second message while the cloud leads goes to the same workspace.
    await t.say('and tell me');
    await t.delivered('and tell me');
    await until(() => userSaid(host, t.chat.id).length === 3, 20_000, 'the second message');
    await until(() => host.store.chat(t.chat.id)?.turns.filter((turn) => turn.state === 'done').length === 2, 20_000, 'the second turn');
    expect(stack.host.machines.all()).toHaveLength(1);

    writeFileSync(join(cloud, 'from-there.txt'), 'by the cloud\n');
    const io: HandbackIO = {
      returned: (ids) => t.env.mirror.resend(ids),
      dir: () => t.env.settingsDir,
      request: handbackRequest(() => t.mac),
      configHome: () => join(t.env.dir, 'claude'),
      turnRunning: () => false,
      audit: () => undefined,
      changed: () => undefined,
    };
    const back = new MacHandback(io);
    await back.offer({ path: t.checkout, workspaceId: t.workspaceId, epoch: 2, kept: false, since: Date.now(), cut: [] });
    expect(back.why(t.checkout)).toBeUndefined();
    expect(readFileSync(join(t.checkout, 'from-there.txt'), 'utf8')).toBe('by the cloud\n');
    expect(readThread(t.chat.id)!.messages.map((m) => m.text)).toEqual(expect.arrayContaining(['ship it', 'and tell me']));
    expect(t.lead.record(t.workspaceId)).toMatchObject({ leader: 'mac', epoch: 3 });
    await t.macQueue().drain();
    expect(t.macRan).toEqual([]);
  });

  it('leaves what the Mac was given to the Mac, and says so', async () => {
    const t = await setup();
    t.beat();
    await t.say('ship it');
    // Read by the Mac, which then could not say what became of it: it may have run.
    t.macFail();
    await expect(t.macQueue().drain()).rejects.toThrow('could not keep it');
    await t.lidShut();
    t.away();
    expect(t.lead.record(t.workspaceId)).toMatchObject({ leader: 'mac' });
    expect(stack.host.machines.all()).toHaveLength(0);
    expect(await t.sent('ship it')).toMatchObject({ state: 'waiting', why: 'your Mac already has it' });
    // What waits behind it says so: the cloud will not run it however long the Mac stays away.
    await t.say('and tell me');
    const behind = await t.sent('and tell me');
    expect(behind).toMatchObject({ state: 'waiting', why: 'an earlier message in this chat is waiting for your Mac' });
    expect(behind.soon).toBeUndefined();
  });

  it('waits for the Mac until it says its copy is up to date', async () => {
    const t = await setup();
    t.beat(false);
    await t.say('ship it');
    await t.lidShut();
    t.away();
    expect(t.lead.record(t.workspaceId)).toMatchObject({ leader: 'mac' });
    expect(await t.sent('ship it')).toMatchObject({ state: 'waiting', why: 'your Mac had not said its copy in your cloud was up to date' });
  });

  it('says when it is only waiting for the Mac to stay away', async () => {
    const t = await setup();
    t.beat();
    await t.say('ship it');
    expect((await t.sent('ship it')).soon).toBeUndefined();
    await t.lidShut();
    expect(await t.sent('ship it')).toMatchObject({ state: 'waiting', soon: true });
  });

  it('waits, and says why, while the person has not let idle workspaces be copied', async () => {
    const t = await setup();
    // What such a Mac says: fenced, and no copy to speak of.
    t.lead.hear({ type: 'lead-beat', boot: 'b', seq: 1, workspaces: [{ id: t.workspaceId, running: [], armed: 1, noIdle: true }] });
    await t.say('ship it');
    await t.lidShut();
    t.away();
    expect(t.lead.record(t.workspaceId)).toMatchObject({ leader: 'mac' });
    expect(stack.host.machines.all()).toHaveLength(0);
    expect(await t.sent('ship it')).toMatchObject({ state: 'waiting', why: 'you have not let your Mac copy idle workspaces (Settings → Cloud on your Mac)' });
  });

  it('does not run what a removed device left, or what its device did not sign', async () => {
    const t = await setup();
    t.beat();
    const forged: QueuedMessage = { v: 1, id: randomBytes(16).toString('base64url'), host: t.phone.state.pinnedHostKey!, device: t.phone.device.publicKey, chatId: t.chat.id, text: 'forged', at: Date.now() };
    expect((await sendOp(t.phone, enqueue(t.phone, 'mac-message', signQueuedMessage(t.mac.state.device!.secretKey, forged), { opId: forged.id }))).view).toBe('applied');
    t.away();
    expect(t.lead.record(t.workspaceId)).toMatchObject({ leader: 'mac' });

    saveQueued(stack.host, []);
    // The Mac is heard again, so the host's own clock takes nothing before the phone is removed.
    t.beat();
    await t.say('from a lost phone');
    await removeClient(t.mac, t.phone.device.publicKey);
    await until(() => stack.host.state.removed.includes(t.phone.device.publicKey), 5000, 'removed');
    t.away();
    expect(t.lead.record(t.workspaceId)).toMatchObject({ leader: 'mac' });
    expect(stack.host.machines.all()).toHaveLength(0);
  });

  it('stays with the Mac, with why, when there is no room', async () => {
    const t = await setup();
    t.beat();
    await t.say('ship it');
    t.pool.pool.limits.maxMachines = 0;
    await t.lidShut();
    t.away();
    expect(t.lead.record(t.workspaceId)).toMatchObject({ leader: 'mac' });
    const { state, why } = await t.sent('ship it');
    expect(state).toBe('waiting');
    expect(why).toMatch(/cloud workspaces/);
    // Still the Mac's to take.
    expect(queued(stack.host)[0]).not.toHaveProperty('by');
  });

  it('keeps a message that may have run through a retry that finds the workspace offline', async () => {
    const t = await setup();
    t.beat();
    await t.say('ship it');
    const workspaces = poolOf(stack.host)!.workspaces;
    const real = workspaces.forward.bind(workspaces);
    let sends = 0;
    // Taken by the workspace with the answer lost; then not reached; then turned away by this host's own gate.
    const forward = vi.spyOn(workspaces, 'forward').mockImplementation(async (...args) => {
      sends += 1;
      if (sends === 1) {
        await real(...args);
        return { state: 'unknown' };
      }
      return sends === 2 ? { state: 'owner-offline' } : { state: 'refused', outcome: { reason: 'archiving' } };
    });
    const { target, host } = await t.start();
    const send = () => deliverAsked(stack.host, t.workspaceId, target, () => true);
    while (sends < 3) expect(await send()).toBe(false);
    expect(queued(stack.host)[0]).toMatchObject({ state: 'waiting', by: 'cloud', tried: true });
    expect(queued(stack.host)[0]).not.toHaveProperty('cloudNo');
    await t.macQueue().drain();
    expect(t.macRan).toEqual([]);

    // The workspace's own receipt settles it: one run.
    forward.mockRestore();
    await t.delivered('ship it');
    await until(() => host.store.chat(t.chat.id)?.turns.some((turn) => turn.state === 'done') === true, 20_000, 'the cloud turn');
    expect(userSaid(host, t.chat.id)).toEqual(['fix the thing', 'ship it']);
  });

  it('puts the queue and the lead right after a restart between the two writes', async () => {
    const t = await setup();
    t.beat();
    await t.say('ship it');
    await t.say('and tell me');
    // This host has had its own first look, so only the restarted one below puts things right.
    t.lead.tick(1, true);
    // Both ways round: claimed with the lead not yet written, and led by the Mac again with a sent one still claimed.
    claimAsked(stack.host, t.workspaceId, [t.chat.id]);
    saveQueued(stack.host, queued(stack.host).map((i) => (i.message.text === 'and tell me' ? { ...i, tried: true as const } : i)));
    await t.macQueue().drain();
    expect(t.macRan).toEqual([]);

    const restarted = new HostLead({
      load: () => stack.host.store.leadFile<LeadFile>(),
      save: (file) => stack.host.store.saveLeadFile(file),
      takeover: hostTakeover(stack.host),
      times: LEAD_TIMES,
      now: stack.host.now,
      audit: () => undefined,
    });
    restarted.tick(1000, true);
    expect(queued(stack.host).map((i) => [i.state, i.by])).toEqual([['waiting', undefined], ['held', undefined]]);
    await t.macQueue().drain();
    // The one a send had left for is the person's to send again.
    expect(t.macRan).toEqual(['ship it']);
  });

  it('takes one answer to a question, and refuses another before the Mac could run it', async () => {
    const t = await setup({ asks: true });
    t.beat();
    const binding = questionBinding(ASKED_AT, 'q1', planQuestionsSignature(QUESTIONS as never));
    await t.say('Four', binding);
    await t.say('Five', binding);
    // With the first one in hand for the cloud, the Mac is not given the second.
    t.lead.tick(1, true);
    claimAsked(stack.host, t.workspaceId, [t.chat.id]);
    await t.macQueue().drain();
    expect(t.macRan).toEqual([]);

    const { host } = await t.start();
    await t.delivered('Four');
    expect(await t.sent('Five')).toMatchObject({ state: 'refused', reason: 'that question already has an answer' });
    // The Mac is away, so the copy of the chat here still shows the question: a later answer is refused too.
    await t.say('Six', binding);
    await t.macQueue().drain();
    expect(t.macRan).toEqual([]);
    expect(await t.sent('Six')).toMatchObject({ state: 'refused' });
    // And neither holds up what comes after.
    await t.say('and tell me');
    await t.delivered('and tell me');
    await until(() => userSaid(host, t.chat.id).length === 3, 20_000, 'the later message');
    expect(userSaid(host, t.chat.id)).toEqual(['fix the thing', 'Four', 'and tell me']);
  });

  it('takes no answer to a question the person dismissed on the Mac', async () => {
    const t = await setup({ asks: true });
    const signature = planQuestionsSignature(QUESTIONS as never);
    updateThread(t.chat.id, { dismissedQuestionSignature: signature });
    await t.env.pass();
    t.beat();
    await t.say('Four', questionBinding(ASKED_AT, 'q1', signature));
    await t.lidShut();
    t.away();
    expect(t.lead.record(t.workspaceId)).toMatchObject({ leader: 'mac' });
    expect(await t.sent('Four')).toMatchObject({ state: 'waiting', why: 'that question is no longer waiting' });
  });

  it('runs each chat with no more autonomy than the Mac gives it, whoever shares the workspace', async () => {
    const t = await setup({ mixed: true });
    t.beat();
    await t.say('ship it');
    await t.say('look', undefined, t.second!.id);
    const { target, host } = await t.start();
    await t.delivered('ship it');
    await t.delivered('look');
    const chats = (host as unknown as { chats: CloudChats }).chats;
    const autonomy = (id: string) => chats.exportChat(id)!.record.fields.autonomy;
    expect(stack.host.machines.byWorkspace(target)).toMatchObject({ autonomy: 'full' });
    expect([autonomy(t.chat.id), autonomy(t.second!.id)]).toEqual(['full', 'default']);

    // A workspace of an earlier release runs every chat with its own permissions: the Default one waits.
    stack.host.machines.update(target, { image: 'an-earlier-release', kept: Date.now() });
    await t.say('and again', undefined, t.second!.id);
    await deliverAsked(stack.host, t.workspaceId, target, () => true);
    expect(queued(stack.host).find((i) => i.message.text === 'and again')).toMatchObject({ state: 'waiting', cloudNo: OVER_GRANTS });
    expect(userSaid(host, t.second!.id)).toEqual(['look']);
    // Nor is such a workspace taken for that chat again, while the Full one may be.
    const blocker = (id: string) => hostTakeover(stack.host).blocker(t.workspaceId, [id], 0);
    expect(blocker(t.second!.id)).toBe(OVER_GRANTS);
    expect(blocker(t.chat.id)).not.toBe(OVER_GRANTS);
  });
});
