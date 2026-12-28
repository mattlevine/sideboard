import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeProjectDirName } from '../mirror/session-files.js';
import { composeIsolatedTurn } from '../orchestrator/turn-compose.js';
import { writeThread } from '../store/thread-store.js';
import { CLOUD_ALSO_PREFIX } from '../threads/injected-notices.js';
import type { Thread } from '../types/thread.js';
import { mirrorState } from './host/host-mirror-ops.js';
import { startCloudStack, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { agentMessage, mirrorMac, userMessage } from './testing/mirror-mac.js';

/**
 * A session the host holds only part of is not handed to a machine
 * (docs/system/self-hosted-cloud.md §25.3): resumed there, the agent would
 * silently lack the rest. Real relay, host and Mac mirror.
 */

const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e';
const line = (content: string) => `${JSON.stringify({ type: 'user', sessionId: SESSION, message: { role: 'user', content } })}\n`;
const CHECKPOINT = `${JSON.stringify({ type: 'file-history-delta', messageId: 'm', snapshotMessageId: 'm', trackingPath: 'a', backup: {}, timestamp: 't' })}\n`;
const BIG = 'x'.repeat(300 * 1024);

const closers: (() => unknown)[] = [];
let stack: CloudStack;
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function mirrored(session: string, passBytes?: number) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'short-session-')));
  closers.push(() => rmSync(root, { recursive: true, force: true }));
  stack = await startCloudStack();
  closers.push(() => stack.close());
  const { mac } = await approveAsOwner(stack);
  const env = mirrorMac(() => mac, passBytes ? { passBytes } : {});
  closers.push(() => env.close(), () => mac.close());
  const checkout = join(root, 'checkout');
  mkdirSync(checkout);
  const chat = env.chat(env.project('app'), { title: 'Fix it', worktreePath: checkout, status: 'idle', sessionId: SESSION });
  env.say(chat, userMessage('fix the thing'), agentMessage('Done.'));
  writeThread(chat);
  const dir = join(env.dir, 'claude', 'projects', claudeProjectDirName(checkout));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${SESSION}.jsonl`);
  writeFileSync(file, session);
  await env.pass();
  /** What a takeover would give the machine. */
  const handed = () => {
    const held = mirrorState(stack.host).mirror.handoff(chat.id).session;
    return held ? Buffer.from(held.files[0]!.data, 'base64').toString('utf8') : null;
  };
  return { env, chat, file, handed };
}

describe('F11: a session the host holds only part of', { timeout: 60_000 }, () => {
  it('hands over a session it holds whole', async () => {
    const session = line('one') + line(BIG) + line('two');
    const t = await mirrored(session);
    expect(t.handed()).toBe(session);
  });

  it.each([
    ['in the first piece sent', line('one') + CHECKPOINT + line('two')],
    ['past the first 256 KB', line('one') + line(BIG) + CHECKPOINT + line('two')],
  ])('hands over none of one with a record it refuses %s', async (_where, session) => {
    const t = await mirrored(session);
    expect(t.handed()).toBeNull();
  });

  it('hands over none of one still on its way, and all of it once it is here', async () => {
    const session = line('one') + line(BIG) + line('two');
    // The lid shuts between the pieces.
    const t = await mirrored(session, 1);
    expect(t.handed()).toBeNull();
    for (let i = 0; i < 6 && t.handed() === null; i++) await t.env.pass();
    expect(t.handed()).toBe(session);
  });

  it('still hands over one whose subagent note was rewritten, as Claude does when it finishes', async () => {
    const session = line('one') + line('two');
    const t = await mirrored(session);
    const side = join(t.file.replace(/\.jsonl$/, ''), 'subagents');
    mkdirSync(side, { recursive: true });
    const meta = join(side, 'agent-a.meta.json');
    for (const note of [{ agentType: 'Explore' }, { agentType: 'Explore', finished: true }]) {
      writeFileSync(meta, JSON.stringify(note));
      t.env.say(t.chat, userMessage(`more ${Object.keys(note).length}`));
      writeThread(t.chat);
      await t.env.pass();
    }
    expect(t.handed()).toBe(session);
  });

  it('hands over none of one rewritten on the Mac', async () => {
    const t = await mirrored(line('one') + line('two'));
    expect(t.handed()).not.toBeNull();
    writeFileSync(t.file, line('one, said again') + line('two') + line('three'));
    t.env.say(t.chat, userMessage('more'));
    writeThread(t.chat);
    await t.env.pass();
    expect(t.handed()).toBeNull();
  });
});

describe('F11: a resumed cloud turn', () => {
  const at = '2026-12-27T00:00:00.000Z';
  const note = `${CLOUD_ALSO_PREFIX} from ${at}. It ran these turns.`;
  const compose = (sessionId: string | null) => {
    const thread = {
      id: 'chat1',
      sessionId,
      messages: [{ role: 'agent', text: note, ts: at }, { role: 'user', text: 'go on', ts: at }],
    } as unknown as Thread;
    return composeIsolatedTurn({ requireThread: () => thread, openSteerPrompt: new Map() } as never, { threadId: 'chat1', promptText: 'go on' } as never).promptForAgent();
  };

  it('is told what ran elsewhere, since the session it resumes does not hold it', () => {
    expect(compose(SESSION)).toContain(note);
    expect(compose(SESSION).endsWith('go on')).toBe(true);
  });

  it('is not told twice when it starts from the history, which holds it', () => {
    expect(compose(null)).toBe('go on');
  });
});
