import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lockCloud } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { readMirrorList, readMirrorPage, sendMirrorCommand } from './client/mirror-client.js';
import { mirrorState } from './host/host-mirror-ops.js';
import { listProjectId } from './list-ids.js';
import { hashName } from './host/host-mirror-store.js';
import { setKeptOnThisMac, stopMirroring } from './mac-mirror-settings.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { agentMessage, diskBytes, mirrorMac, userMessage } from './testing/mirror-mac.js';

/**
 * F12, the mirror store on the host (docs/system/self-hosted-cloud.md §25.7):
 * a real relay and cloud host, the owner Mac's uploader over a real session,
 * and a phone reading. Canary secrets only.
 */

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const line = (content: string, extra: Record<string, unknown> = {}) => ({ type: 'user', sessionId: SESSION, message: { role: 'user', content }, ...extra });

describe('F12: the mirror store on the host', { timeout: 60_000 }, () => {
  let stack: CloudStack;
  const closers: (() => void)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) close();
    await stack?.close();
  });

  async function setup(opts: Parameters<typeof mirrorMac>[1] = {}) {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    const env = mirrorMac(() => mac, opts);
    closers.push(() => env.close(), () => mac.close(), () => phone.close());
    return { mac, phone, env };
  }

  const hostDir = () => join(stack.dataDir, 'mirror');
  const chatDir = (id: string) => `c/${hashName(id)}`;
  const heldSession = (chatId: string, path: string) => {
    const { sessions } = mirrorState(stack.host).mirror;
    const file = sessions.index(chatDir(chatId))?.files[path];
    return file ? sessions.content(chatDir(chatId), path, file).toString('utf8') : null;
  };
  const texts = async (phone: CloudClient, chatId: string) => (await readMirrorPage(phone, chatId))!.messages.map((m) => m.text);

  it('lists and reads every mirrored chat on the phone with the Mac stopped', async () => {
    const { mac, phone, env } = await setup();
    const app = env.project('app');
    const site = env.project('site');
    const one = env.chat(app, { title: 'Fix the login' });
    const two = env.chat(app, { title: 'Second chat', worktreePath: one.worktreePath, agentBlock: { kind: 'question' } as never });
    const three = env.chat(site, { title: 'New page', agent: 'codex' });
    env.say(one, userMessage(`the login fails in ${one.worktreePath}/src/login.ts`), agentMessage('Fixed.'));
    env.say(two, userMessage('and the logout'));
    env.say(three, userMessage('add a page'), agentMessage('Added.'));
    await env.pass();
    expect((await readMirrorList(phone)).macOnline).toBe(true);

    mac.close();
    let list = await readMirrorList(phone);
    for (let i = 0; i < 100 && list.macOnline; i++) {
      await new Promise((r) => setTimeout(r, 20));
      list = await readMirrorList(phone);
    }
    expect(list.macOnline).toBe(false);
    expect(list.rows.map((r) => [r.project, r.leader, r.macOnline, r.chats.map((c) => c.title)]).sort()).toEqual([
      ['app', 'mac', false, ['Fix the login', 'Second chat']],
      ['site', 'mac', false, ['New page']],
    ]);
    expect(list.rows.flatMap((r) => r.chats).find((c) => c.chatId === two.id)?.waits).toBe(true);
    expect(await texts(phone, one.id)).toEqual(['the login fails in {{sideboard:worktree}}/src/login.ts', 'Fixed.']);
    expect(await texts(phone, two.id)).toEqual(['and the logout']);
    expect(await texts(phone, three.id)).toEqual(['add a page', 'Added.']);
    expect(await readMirrorPage(phone, 'chat-99')).toBeNull();
    // Reading started nothing.
    expect(stack.host.machines.all()).toEqual([]);
  });

  it('pages a long chat, and sends only what was added', async () => {
    const { phone, env } = await setup();
    const chat = env.chat(env.project('app'), { title: 'Long' });
    env.say(chat, ...Array.from({ length: 40 }, (_, i) => agentMessage(`${i} ${'x'.repeat(10_000)}`)));
    await env.pass();
    const newest = (await readMirrorPage(phone, chat.id))!;
    expect(newest.more).toBe(true);
    expect(newest.messages.at(-1)!.text.startsWith('39 ')).toBe(true);
    const older = (await readMirrorPage(phone, chat.id, newest.from))!;
    expect(older.messages.at(-1)!.text.startsWith(`${newest.from - 1} `)).toBe(true);

    env.sent.length = 0;
    env.say(chat, userMessage('one more'));
    await env.pass();
    const records = env.sent.filter((c) => c.cmd === 'record');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ from: 40, messages: [{ text: 'one more' }] });
  });

  it('sends nothing of a project kept on this Mac (canary), and deletes what it had when a project is kept', async () => {
    const { phone, env } = await setup();
    const secretProject = `proj-${canary()}`;
    const kept = env.project(secretProject);
    const open = env.project('app');
    const hidden = env.chat(kept, { title: canary(), branchName: canary(), sessionId: SESSION });
    const said = canary();
    env.say(hidden, userMessage(said));
    env.writeSession(hidden, [line(said)]);
    const shown = env.chat(open, { title: 'Shown', sessionId: SESSION });
    env.say(shown, userMessage('hello'));
    env.writeSession(shown, [line('hello')]);
    setKeptOnThisMac(env.settingsDir, kept, true);
    await env.pass();

    const everything = JSON.stringify(env.sent) + env.sent.map((c) => (c.cmd === 'chunk' ? Buffer.from(c.data, 'base64').toString() : '')).join('');
    for (const word of [secretProject, hidden.title, hidden.branchName, said, hidden.id]) expect(everything).not.toContain(word);
    expect((await readMirrorList(phone)).rows.map((r) => r.project)).toEqual(['app']);
    expect(heldSession(shown.id, `${SESSION}.jsonl`)).toContain('hello');

    setKeptOnThisMac(env.settingsDir, open, true);
    env.mirror.reset();
    await env.pass();
    expect((await readMirrorList(phone)).rows).toEqual([]);
    expect(await readMirrorPage(phone, shown.id)).toBeNull();
    expect(mirrorState(stack.host).mirror.sessions.index(chatDir(shown.id))).toBeNull();
    expect(existsSync(join(hostDir(), chatDir(shown.id)))).toBe(false);
  });

  it('does not mirror a project the cloud cannot reach', async () => {
    const { phone, env } = await setup();
    const local = env.project('local-only');
    env.unreachable.add(local);
    env.say(env.chat(local, { title: 'Local' }), userMessage('stays'));
    await env.pass();
    expect((await readMirrorList(phone)).rows).toEqual([]);
    expect(env.sent.filter((c) => c.cmd !== 'directory')).toEqual([]);
  });

  it('names the projects the cloud cannot carry, so the phone can say they need the Mac, and never a kept one', async () => {
    const secret = `proj-${canary()}`;
    let projects: string[] = [];
    const slugs = new Map<string, string>();
    const { mac, phone, env } = await setup({ projects: () => projects, repoSlug: (path) => slugs.get(path) });
    const [synced, noApp, noRepo, kept] = ['synced', 'no-app', 'no-repo', secret].map((name) => env.project(name)) as [string, string, string, string];
    projects = [synced, noApp, noRepo, kept];
    slugs.set(synced, 'owner/synced').set(noApp, 'owner/no-app').set(kept, 'owner/kept');
    env.unreachable.add(noApp).add(noRepo);
    setKeptOnThisMac(env.settingsDir, kept, true);
    await env.pass();

    const list = await readMirrorList(phone);
    expect(list.projects.map((p) => p.name)).toEqual(['synced']);
    expect(list.macOnly).toEqual([
      { id: listProjectId(noApp), name: 'no-app', why: 'no-access' },
      { id: listProjectId(noRepo), name: 'no-repo', why: 'no-repo' },
    ]);
    expect(JSON.stringify([env.sent, list])).not.toContain(secret);

    // Keeping one takes its name back, and stopping takes the whole list.
    setKeptOnThisMac(env.settingsDir, noApp, true);
    await env.pass();
    expect((await readMirrorList(phone)).macOnly?.map((p) => p.name)).toEqual(['no-repo']);
    mac.close();
    expect((await readMirrorList(phone)).macOnly?.map((p) => p.name)).toEqual(['no-repo']);
  });

  it('forgets those names on stopping', async () => {
    let projects: string[] = [];
    const { phone, env } = await setup({ projects: () => projects });
    const local = env.project('local-only');
    projects = [local];
    env.unreachable.add(local);
    await env.pass();
    expect((await readMirrorList(phone)).macOnly).toHaveLength(1);
    stopMirroring(env.settingsDir);
    await env.pass();
    expect((await readMirrorList(phone)).macOnly).toBeUndefined();
  });

  it('keeps nothing readable on the host’s disk', async () => {
    const { env } = await setup();
    const words = { project: canary(), title: canary(), branch: canary(), message: canary(), session: canary() };
    const chat = env.chat(env.project(words.project), { title: words.title, branchName: words.branch, sessionId: SESSION });
    env.say(chat, userMessage(words.message));
    env.writeSession(chat, [line(words.session)]);
    await env.pass();
    expect(heldSession(chat.id, `${SESSION}.jsonl`)).toContain(words.session);

    const disk = diskBytes(stack.dataDir);
    for (const word of Object.values(words)) {
      expect(disk.includes(word), word).toBe(false);
      expect(disk.includes(Buffer.from(word).toString('base64').slice(4, 24))).toBe(false);
    }
    expect(disk.includes(chat.id)).toBe(false);
    expect(disk.includes(SESSION)).toBe(false);
    for (const word of Object.values(words)) expect(stack.relayLog.join('\n')).not.toContain(word);
  });

  it('deletes the host’s copy of an archived chat, on stopping, and on Lock', async () => {
    const { phone, env } = await setup();
    const app = env.project('app');
    const gone = env.chat(app, { title: 'Gone', sessionId: SESSION });
    env.say(gone, userMessage('bye'));
    env.writeSession(gone, [line('bye')]);
    const stays = env.chat(app, { title: 'Stays' });
    env.say(stays, userMessage('hi'));
    await env.pass();
    expect(existsSync(join(hostDir(), chatDir(gone.id)))).toBe(true);

    gone.status = 'archived';
    await env.pass();
    expect(existsSync(join(hostDir(), chatDir(gone.id)))).toBe(false);
    expect((await readMirrorList(phone)).rows.flatMap((r) => r.chats).map((c) => c.title)).toEqual(['Stays']);

    stopMirroring(env.settingsDir);
    await env.pass();
    expect((await readMirrorList(phone)).rows).toEqual([]);
    expect(existsSync(join(hostDir(), chatDir(stays.id)))).toBe(false);
    env.sent.length = 0;
    env.say(stays, userMessage('after stopping'));
    await env.pass();
    expect(env.sent).toEqual([]);
  });

  it('wipes the copy and its key on Lock', async () => {
    const { mac, env } = await setup();
    env.say(env.chat(env.project('app'), { title: 'T' }), userMessage('hi'));
    await env.pass();
    expect(existsSync(join(stack.dataDir, 'mirror.key'))).toBe(true);
    await lockCloud(mac);
    await until(() => !existsSync(join(stack.dataDir, 'mirror')) && !existsSync(join(stack.dataDir, 'mirror.key')), 5000, 'wiped');
  });

  it('sends nothing without a host, or before the person said yes', async () => {
    let host: string | null = null;
    const { env } = await setup({ host: () => host });
    env.say(env.chat(env.project('app'), { title: 'T' }), userMessage('hi'));
    await env.pass();
    host = 'another-host'; // approved, but the person said yes to a different one
    await env.pass();
    const unasked = mirrorMac(() => {
      throw new Error('nothing may be sent');
    }, { consent: false });
    closers.push(() => unasked.close());
    unasked.say(unasked.chat(unasked.project('app'), { title: 'T' }), userMessage('hi'));
    await unasked.pass();
    expect(env.sent).toEqual([]);
    expect(unasked.sent).toEqual([]);
    expect(existsSync(join(stack.dataDir, 'mirror'))).toBe(false);
  });

  it('lets only the owner Mac write', async () => {
    const { phone, env } = await setup();
    const chat = env.chat(env.project('app'), { title: 'T' });
    env.say(chat, userMessage('hi'));
    await env.pass();
    await expect(sendMirrorCommand(phone, { cmd: 'directory', workspaces: [] })).rejects.toThrow(/only the owner Mac/);
    expect(await texts(phone, chat.id)).toEqual(['hi']);
  });

  it('takes session files as appends, and masks tokens in chats and sessions', async () => {
    const { phone, env } = await setup();
    const tail = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
    const tokens = [`ghp_${tail}`, `github_pat_${tail}`, `fm2_${tail}`];
    const chat = env.chat(env.project('app'), { title: `title ${tokens[0]}`, sessionId: SESSION });
    env.say(chat, userMessage(`my tokens ${tokens.join(' ')} FlyV1 ${tokens[2]}`), agentMessage(`first line\n${tokens[2]}`));
    env.writeSession(chat, [line(`one ${tokens.join(' ')}`), line(`\n${tokens[2]}`)]);
    await env.pass();
    const path = `${SESSION}.jsonl`;
    const first = heldSession(chat.id, path)!;
    const local = () => readFileSync(env.sessionFile(chat), 'utf8');
    expect(first).toHaveLength(local().length);

    // Appended to: only the new bytes go.
    env.sent.length = 0;
    env.writeSession(chat, [line(`one ${tokens.join(' ')}`), line(`\n${tokens[2]}`), line('two')]);
    await env.pass();
    const chunks = env.sent.filter((c) => c.cmd === 'chunk');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ offset: first.length });
    expect(heldSession(chat.id, path)).toHaveLength(local().length);

    const seen = JSON.stringify(env.sent) + heldSession(chat.id, path) + JSON.stringify(await readMirrorPage(phone, chat.id)) + JSON.stringify(await readMirrorList(phone));
    for (const token of tokens) expect(seen).not.toContain(token);
    expect(seen).not.toContain(tail);

    // Rewritten: no longer an append, so the host keeps what it has.
    const before = heldSession(chat.id, path);
    env.writeSession(chat, [line('rewritten'), line('x'.repeat(2000))]);
    env.mirror.reset();
    await env.pass();
    expect(heldSession(chat.id, path)).toBe(before);
  });

  it('takes a Codex rollout, and no second one for the same session', async () => {
    const { env } = await setup();
    const chat = env.chat(env.project('app'), { title: 'C', agent: 'codex', sessionId: SESSION });
    env.say(chat, userMessage('hi'));
    const day = join(env.dir, 'claude', 'sessions', '2026', '12', '25');
    mkdirSync(day, { recursive: true });
    const name = (at: string) => `rollout-2026-12-25T${at}-${SESSION}.jsonl`;
    const body = `${JSON.stringify({ type: 'session_meta', payload: { id: SESSION } })}\n${JSON.stringify({ type: 'response_item', payload: { text: 'hi' } })}\n`;
    writeFileSync(join(day, name('10-00-00')), body);
    await env.pass();
    expect(heldSession(chat.id, `2026/12/25/${name('10-00-00')}`)).toBe(body);
    writeFileSync(join(day, name('11-00-00')), body);
    env.touch(chat);
    await env.pass();
    expect(heldSession(chat.id, `2026/12/25/${name('11-00-00')}`)).toBeNull();
  });

  it('logs a session record the host refuses, without its content', async () => {
    const { phone, env } = await setup();
    const secret = canary();
    const chat = env.chat(env.project('app'), { title: 'T', sessionId: SESSION });
    env.say(chat, userMessage('hi'));
    env.writeSession(chat, [line('hi'), { type: 'worktree-state', sessionId: SESSION, worktreeSession: { originalCwd: secret } }]);
    await env.pass();
    expect(heldSession(chat.id, `${SESSION}.jsonl`)).toBeNull();
    const logged = stack.host.store.audit().filter((e) => e.event === 'session-record-refused');
    expect(logged.map((e) => [e.data.harness, e.data.recordType, e.data.file])).toEqual([['claude', 'worktree-state', `${SESSION}.jsonl`]]);
    expect(JSON.stringify(logged)).not.toContain(secret);
    // The chat itself is still mirrored, and the file is not offered again.
    expect(await texts(phone, chat.id)).toEqual(['hi']);
    env.sent.length = 0;
    env.touch(chat);
    await env.pass();
    expect(env.sent.filter((c) => c.cmd === 'chunk')).toEqual([]);
  });

  it('a chat the host will not take does not hold back the others, or resend them', async () => {
    const { phone, env } = await setup();
    const app = env.project('app');
    const huge = env.chat(app, { title: 'Huge' });
    env.say(huge, ...Array.from({ length: 20_001 }, () => agentMessage('x')));
    const fine = env.chat(app, { title: 'Fine' });
    env.say(fine, userMessage('hi'));
    await env.mirror.pass();
    expect(env.mirror.status().error).toMatch(/1 could not be sent: more than 20000 messages/);
    expect(await texts(phone, fine.id)).toEqual(['hi']);
    env.sent.length = 0;
    await env.mirror.pass();
    expect(env.sent).toEqual([]);
  });

  it('goes on across passes when one is not enough', async () => {
    const { phone, env } = await setup({ passBytes: 100_000 });
    const app = env.project('app');
    const big = env.chat(app, { title: 'Big', sessionId: SESSION });
    env.say(big, userMessage('hi'));
    env.writeSession(big, Array.from({ length: 30 }, (_, i) => line(`${i} ${'y'.repeat(20_000)}`)));
    const other = env.chat(app, { title: 'Other' });
    env.say(other, userMessage('there'));
    const length = readFileSync(env.sessionFile(big)).length;
    for (let i = 0; i < 12 && heldSession(big.id, `${SESSION}.jsonl`)?.length !== length; i++) await env.pass();
    expect(heldSession(big.id, `${SESSION}.jsonl`)).toBe(readFileSync(env.sessionFile(big), 'utf8'));
    await env.pass();
    expect(await texts(phone, other.id)).toEqual(['there']);
  });
});
