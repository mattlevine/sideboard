/**
 * The hold, end to end: a real relay with a fake Slack (Web API + Socket Mode),
 * and the desktop's Slack Listen on a real socket. Only the agent turn is stubbed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { Orchestrator } from '../orchestrator/orchestrator.js';
import { startRelayServer, type RelayServerHandle } from '../relay/server.js';
import { readThread, updateThread } from '../store/thread-store.js';
import { runSlackListen } from './listen.js';
import { SlackRelayHub } from './relay-hub.js';
import { upsertSlackWorkspace } from './workspaces.js';

async function fakeSlack() {
  const posts: Array<{ channel: string; text: string }> = [];
  const socketMode = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => socketMode.once('listening', resolve));
  let events: WebSocket | null = null;
  socketMode.on('connection', (ws) => {
    events = ws;
  });
  const { port } = socketMode.address() as { port: number };

  const fetchImpl = (async (url, init) => {
    const method = String(url).split('/api/')[1]?.split('?')[0] ?? '';
    const headers = new Headers(init?.headers);
    const reply = (body: object) => new Response(JSON.stringify({ ok: true, ...body }));
    if (method === 'apps.connections.open') return reply({ url: `ws://127.0.0.1:${port}` });
    if (method === 'auth.test') {
      const user = headers.get('authorization')?.includes('xoxp-') ? 'Umatt' : 'Bbot';
      return reply({ team_id: 'T1', user_id: user });
    }
    if (method === 'chat.postMessage' || method === 'chat.update') {
      const body = new URLSearchParams(String(init?.body ?? ''));
      posts.push({ channel: body.get('channel') ?? '', text: body.get('text') ?? '' });
      return reply({ ts: '900.0', channel: body.get('channel') });
    }
    return reply({});
  }) as typeof fetch;

  let n = 0;
  return {
    posts,
    fetchImpl,
    connected: () => vi.waitFor(() => expect(events).not.toBeNull()),
    send(type: 'message' | 'app_mention', channel: string, text: string) {
      n += 1;
      events!.send(
        JSON.stringify({
          type: 'events_api',
          envelope_id: `e${n}`,
          payload: {
            team_id: 'T1',
            event: {
              type,
              channel,
              ...(type === 'message' ? { channel_type: 'im' } : {}),
              ts: `${n}.0`,
              user: 'Umatt',
              text,
            },
          },
        }),
      );
    },
    close: () => {
      for (const client of socketMode.clients) client.terminate();
      return new Promise((resolve) => socketMode.close(resolve));
    },
  };
}

/** Every prompt "runs" at once and answers with what it was asked. */
function stubAgent() {
  const prompts: string[] = [];
  const answers = new Map<string, string>();
  vi.spyOn(Orchestrator.prototype, 'send').mockImplementation(async (id, prompt) => {
    prompts.push(prompt);
    const answer = `done: ${prompt.split('\n').at(-1)}`;
    answers.set(id, answer);
    const thread = readThread(id)!;
    const ts = new Date().toISOString();
    updateThread(id, {
      messages: [
        ...thread.messages,
        { role: 'user', text: prompt, ts },
        { role: 'agent', text: answer, ts },
      ],
    });
    return readThread(id)!;
  });
  vi.spyOn(Orchestrator.prototype, 'waitForTurn').mockImplementation(async (id) => readThread(id)!);
  vi.spyOn(Orchestrator.prototype, 'getTurnResult').mockImplementation((id) => ({
    text: answers.get(id) ?? '',
    status: 'idle',
    taskState: 'completed',
    sessionId: null,
    lastError: null,
    stillRunning: false,
    progress: null,
    lastActivityAt: null,
    usage: null,
  }));
  return prompts;
}

describe('Slack messages held while every Mac is asleep', () => {
  let relay: RelayServerHandle | null = null;
  let slack: Awaited<ReturnType<typeof fakeSlack>> | null = null;
  const macs: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(macs.splice(0).map((stop) => stop()));
    await relay?.close();
    relay = null;
    await slack?.close();
    slack = null;
    vi.restoreAllMocks();
  });

  it('runs each one once when a Mac registers, after telling Slack it is held', async () => {
    const fake = (slack = await fakeSlack());
    const prompts = stubAgent();
    const hub = new SlackRelayHub({ fetchImpl: fake.fetchImpl, onLog: () => undefined });
    relay = await startRelayServer({
      appToken: 'xapp-test',
      port: 0,
      host: '127.0.0.1',
      hub,
      fetchImpl: fake.fetchImpl,
      onLog: () => undefined,
    });
    await fake.connected();
    upsertSlackWorkspace({
      team_id: 'T1',
      team_name: 'Team',
      bot_token: 'xoxb-bot',
      user_token: 'xoxp-user',
      user_id: 'Umatt',
      connected_at: new Date().toISOString(),
    });

    const wake = () => {
      const stop = new AbortController();
      const done = runSlackListen({
        relayUrl: relay!.url,
        signal: stop.signal,
        fetchImpl: fake.fetchImpl,
        addReaction: async () => undefined,
        onLog: () => undefined,
      });
      const sleep = async () => {
        stop.abort();
        await done;
        await vi.waitFor(() => expect(hub.listSessions()).toEqual([]));
      };
      macs.push(sleep);
      return sleep;
    };

    // The Mac connects once (the relay learns the bot token), then sleeps.
    const sleep = wake();
    await vi.waitFor(() => expect(hub.listSessions()).toHaveLength(1));
    await sleep();
    macs.length = 0;

    fake.send('message', 'D1', 'check the build');
    fake.send('app_mention', 'C1', '<@Bbot> first mention');
    fake.send('app_mention', 'C1', '<@Bbot> second mention');
    await vi.waitFor(() => expect(fake.posts).toHaveLength(3));
    expect(fake.posts[0]!.text).toContain('holding this message');
    expect(fake.posts[2]!.text).toContain('3 waiting');
    expect(prompts).toEqual([]);

    const sleepAgain = wake();
    await vi.waitFor(() => expect(prompts).toHaveLength(3), { timeout: 10_000 });
    // Held mentions run one after another; a later one must not replace an earlier one.
    expect(prompts.filter((p) => p.startsWith('Slack @mention'))).toEqual([
      'Slack @mention\n\nfirst mention',
      'Slack @mention\n\nsecond mention',
    ]);
    expect(prompts).toContain('Slack DM\n\ncheck the build');
    for (const answer of ['done: check the build', 'done: first mention', 'done: second mention']) {
      await vi.waitFor(() => expect(fake.posts.map((p) => p.text).join('\n')).toContain(answer), {
        timeout: 10_000,
      });
    }

    await sleepAgain();
    macs.length = 0;
    wake();
    await vi.waitFor(() => expect(hub.listSessions()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(prompts).toHaveLength(3);
  }, 30_000);
});
