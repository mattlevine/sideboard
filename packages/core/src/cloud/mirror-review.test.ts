import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readMirrorList, sendMirrorCommand } from './client/mirror-client.js';
import { maskTokens } from './github/credentials.js';
import { HostMirror } from './host/host-mirror.js';
import { SessionCopies } from './host/host-mirror-session.js';
import { hashName, MirrorFiles } from './host/host-mirror-store.js';
import { markProjectsSeen, readMirrorSettings, setKeptOnThisMac, startMirroring, stopMirroring, unseenProjects } from './mac-mirror-settings.js';
import type { MirrorCommand, MirrorWorkspace } from './mirror-wire.js';
import { canary, startCloudStack, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { agentMessage, mirrorMac, userMessage } from './testing/mirror-mac.js';

/** What the review of F12 found (docs/system/self-hosted-cloud.md §25.7), each case as it was reproduced. */

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const line = (content: string) => ({ type: 'user', sessionId: SESSION, message: { role: 'user', content } });
const chunksOf = (sent: MirrorCommand[]) => sent.filter((c) => c.cmd === 'chunk');

describe('F12: Keep and Stop during a pass', { timeout: 60_000 }, () => {
  let stack: CloudStack | undefined;
  const closers: (() => void)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) close();
    await stack?.close();
    stack = undefined;
  });

  async function setup() {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    const env = mirrorMac(() => mac);
    closers.push(() => env.close(), () => mac.close(), () => phone.close());
    return { phone, env };
  }

  /** A project whose chat has a session of many chunks. */
  function big(env: ReturnType<typeof mirrorMac>, name: string) {
    const repo = env.project(name);
    const chat = env.chat(repo, { title: 'Big', sessionId: SESSION });
    env.say(chat, userMessage('hi'));
    env.writeSession(chat, Array.from({ length: 200 }, (_, i) => line(`${i} ${'y'.repeat(20_000)}`)));
    return { repo, chat };
  }

  for (const [name, choose] of [
    ['Keep on this Mac', (dir: string, repo: string) => setKeptOnThisMac(dir, repo, true)],
    ['Stop and delete the copy', (dir: string) => stopMirroring(dir)],
  ] as const) {
    it(`${name} pressed while the projects are being checked: nothing of it goes`, async () => {
      const { phone, env } = await setup();
      const secret = `proj-${canary()}`;
      const { repo, chat } = big(env, secret);
      env.during.reaching = () => choose(env.settingsDir, repo);
      await env.pass();
      expect(env.sent).toEqual([]);
      env.during.reaching = undefined;
      await env.pass();
      expect(JSON.stringify(env.sent)).not.toContain(secret);
      expect(JSON.stringify(env.sent)).not.toContain(chat.id);
      expect((await readMirrorList(phone)).rows).toEqual([]);
    });

    it(`${name} pressed at the first chunk of a session: no other chunk goes, and the copy is deleted`, async () => {
      const { phone, env } = await setup();
      const { repo } = big(env, 'app');
      env.during.sent = (command) => {
        if (command.cmd === 'chunk') choose(env.settingsDir, repo);
      };
      await env.pass();
      expect(chunksOf(env.sent)).toHaveLength(1);
      env.during.sent = undefined;
      await env.mirror.changed();
      expect(env.mirror.status().error).toBeNull();
      expect(chunksOf(env.sent)).toHaveLength(1);
      expect((await readMirrorList(phone)).rows).toEqual([]);
    });
  }

  it('pushes the list right after an archive, ahead of what is still uploading', async () => {
    const { phone, env } = await setup();
    const gone = env.chat(env.project('site'), { title: 'Gone soon' });
    env.say(gone, userMessage('hi'));
    await env.pass();
    big(env, 'app');
    let at = -1;
    env.during.sent = (command) => {
      if (command.cmd !== 'chunk' || at !== -1) return;
      gone.status = 'archived';
      at = env.sent.length;
      env.mirror.left(gone.id);
    };
    await env.mirror.pass();
    await env.mirror.pass();
    expect(env.sent[at]).toMatchObject({ cmd: 'directory' });
    expect(JSON.stringify(env.sent[at])).not.toContain(gone.id);
    expect((await readMirrorList(phone)).rows.map((r) => r.project)).toEqual(['app']);
    // The upload it cut short went on afterwards.
    expect(chunksOf(env.sent).length).toBeGreaterThan(1);
  });

  it('a change while a pass runs is applied right after it', async () => {
    const { phone, env } = await setup();
    const { repo } = big(env, 'app');
    let followed: Promise<void> | undefined;
    env.during.sent = (command) => {
      if (command.cmd !== 'chunk' || followed) return;
      setKeptOnThisMac(env.settingsDir, repo, true);
      followed = env.mirror.changed();
    };
    await env.mirror.pass();
    await followed;
    expect((await readMirrorList(phone)).rows).toEqual([]);
  });

  it('a project is noted to be said the first time it is sent, and not again', async () => {
    const { env } = await setup();
    const app = env.project('app');
    env.say(env.chat(app, { title: 'T' }), userMessage('hi'));
    await env.pass();
    expect(unseenProjects(env.settingsDir)).toEqual([app]);
    markProjectsSeen(env.settingsDir, [app]);
    // One added later, or let in by the host's answer: it is said, the first one is not again.
    const site = env.project('site');
    env.say(env.chat(site, { title: 'T' }), userMessage('hi'));
    setKeptOnThisMac(env.settingsDir, env.project('private'), true);
    env.say(env.chat(env.project('private'), { title: 'T' }), userMessage('hi'));
    env.mirror.reset();
    await env.pass();
    expect(unseenProjects(env.settingsDir)).toEqual([site]);
  });

  it('Start pressed again while the delete is on its way is kept', async () => {
    const { env } = await setup();
    env.say(env.chat(env.project('app'), { title: 'T' }), userMessage('hi'));
    await env.pass();
    stopMirroring(env.settingsDir);
    env.during.sent = () => startMirroring(env.settingsDir, 'host-1');
    await env.pass();
    expect(readMirrorSettings(env.settingsDir)).toMatchObject({ host: 'host-1' });
    expect(readMirrorSettings(env.settingsDir).off).toBeUndefined();
  });
});

describe('F12: a command in several frames', () => {
  const big: MirrorCommand = { cmd: 'record', chatId: 'chat-1', fields: {}, from: 0, messages: [agentMessage('z'.repeat(700_000))] };
  const client = (reply: (message: Record<string, unknown>) => Record<string, unknown>, sent: unknown[] = []) => ({
    async request(message: Record<string, unknown>) {
      sent.push(message.part);
      return reply(message) as never;
    },
  });
  const ok = (m: Record<string, unknown>) => ({ type: 'mirror-ok', id: m.id, part: m.part });

  it('checks before every frame', async () => {
    const sent: unknown[] = [];
    let stop = false;
    const check = () => {
      if (stop) throw new Error('stopped');
    };
    const stopping = client((m) => ((stop = true), ok(m)), sent);
    await expect(sendMirrorCommand(stopping, big, { check })).rejects.toThrow('stopped');
    expect(sent).toEqual([0]);
  });

  it('takes only the answer to the frame it sent', async () => {
    await expect(sendMirrorCommand(client((m) => ({ ...ok(m), id: 'm-earlier' })), big)).rejects.toThrow(/another request/);
    await expect(sendMirrorCommand(client((m) => ({ ...ok(m), part: 9 })), big)).rejects.toThrow(/another request/);
  });
});

describe('F12: the host’s files', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const files = (maxBytes?: number) => {
    const dir = mkdtempSync(join(tmpdir(), 'mirror-host-'));
    made.push(dir);
    const key = randomBytes(32);
    return new MirrorFiles(dir, () => key, () => false, maxBytes);
  };
  const list = (chatIds: string[], title = 't'): MirrorWorkspace[] => [
    { id: 'w', project: 'app', projectId: 'p', title, branch: 'b', chats: chatIds.map((chatId) => ({ chatId, title, agent: 'claude', status: 'idle', waits: false, updatedAt: 1 })) },
  ];
  const record = (mirror: HostMirror, chatId: string, text: string) => mirror.apply({ cmd: 'record', chatId, fields: {}, from: 0, messages: [agentMessage(text)] });
  const held = (mirror: HostMirror) => mirror.directory().workspaces.flatMap((w) => w.chats.map((c) => c.chatId));

  it('deletes and removes from a full mirror, even when the new list is larger', async () => {
    const store = files(6000);
    const mirror = new HostMirror(store, () => {}, () => 1);
    await mirror.apply({ cmd: 'directory', workspaces: list(['chat-1', 'chat-2']) });
    await record(mirror, 'chat-1', 'x'.repeat(2000));
    await record(mirror, 'chat-2', 'x'.repeat(2500));
    await expect(record(mirror, 'chat-1', 'x'.repeat(6000))).rejects.toThrow(/full/);
    await mirror.apply({ cmd: 'directory', workspaces: list(['chat-1'], 'a longer title '.repeat(13)) });
    expect(held(mirror)).toEqual(['chat-1']);
    expect(store.list('c')).toEqual([hashName('chat-1')]);
  });

  it('deletes what a refused list leaves out', async () => {
    const store = files();
    const mirror = new HostMirror(store, () => {}, () => 1);
    await mirror.apply({ cmd: 'directory', workspaces: list(['chat-1', 'chat-2']) });
    await record(mirror, 'chat-1', 'one');
    await record(mirror, 'chat-2', 'two');
    const tooMany = list(['chat-1', ...Array.from({ length: 2000 }, (_, i) => `chat-${i + 10}`)]);
    await expect(mirror.apply({ cmd: 'directory', workspaces: tooMany })).rejects.toThrow(/more than/);
    expect(held(mirror)).toEqual(['chat-1']);
    expect(store.list('c')).toEqual([hashName('chat-1')]);
  });

  it('refuses the session paths `acceptChunk` refuses: case, Unicode form, and file against folder', async () => {
    const copies = new SessionCopies(files(), () => {});
    const accept = async (path: string) => {
      const result = await copies.accept('c/x', 'claude', SESSION, { path: `${SESSION}/tool-results/${path}`, offset: 0, bytes: Buffer.from('a'), prefixSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' });
      return result.status === 'refused' ? result.reason : result.status;
    };
    expect(await accept('Out/a.txt')).toBe('accepted');
    expect(await accept('out/b.txt')).toBe('case collision');
    expect(await accept('Out/A.txt')).toBe('case collision');
    expect(await accept('Out/b.txt')).toBe('accepted');
    expect(await accept('caf\u00e9/a.txt')).toBe('accepted');
    expect(await accept('cafe\u0301/b.txt')).toBe('case collision');
    expect(await accept('Out')).toBe('bad path');
    expect(await accept('Out/a.txt/deeper.txt')).toBe('bad path');
  });
});

describe('F12: tokens are starred wherever they start', () => {
  const tail = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
  const esc = String.fromCharCode(27);
  it.each([
    ['after a colour code', `${esc}[32mfm2_${tail}`],
    ['after a colour code in a session line', JSON.stringify(`${esc}[1;32mfm2_${tail}${esc}[0m`)],
    ['after %20', `Authorization=FlyV1%20fm2_${tail}`],
    ['after %3D', `token%3Dfo1_${tail}`],
    ['with an encoded slash inside', `fm2_A1b2%2FC3d4E5f6G7h8I9j0K1l2M3n4`],
  ])('%s', (_, text) => {
    const out = maskTokens(text);
    expect(out).toHaveLength(text.length);
    expect(out).not.toContain('E5f6G7h8');
    if (text.startsWith('"')) expect(() => JSON.parse(out)).not.toThrow();
  });

  const token = `fm2_${tail}`;
  it.each([
    ['at the start', ''],
    ['after a space', 'token '],
    ['after punctuation', '('],
    ['after =', 'FLY_API_TOKEN='],
    ['after a quote', '"'],
    ['after an underscore', 'TOKEN_'],
    ['after a colour code written out', 'printf "\\x1b[32m'],
    ['after a colour reset', `${esc}[m`],
    ['after an encoded /', '%2F'],
    ['after a twice-encoded =', '%253D'],
    ['after a JSON newline', 'line\\n'],
    ['after a JSON \\u003d', 'key\\u003d'],
  ])('%s', (_, before) => {
    expect(maskTokens(`${before}${token}`)).toBe(`${before}${'*'.repeat(token.length)}`);
  });

  it('leaves ordinary text that only holds a prefix', () => {
    for (const text of [
      'fm2_config',
      'FlyV1 compatible',
      'src/fo1_test.ts',
      'info1_description_of_the_first_column',
      'confm2_settings_for_the_second_screen',
      `abc9${token}`,
      `Xfo1_${tail}`,
      // The letters before are a word, whatever came before the word.
      `${esc}[32minfo1_description_of_the_first_column`,
      '%20info1_description_of_the_first_column',
      'line\\ninfo1_description_of_the_first_column',
    ])
      expect(maskTokens(text)).toBe(text);
  });
});
