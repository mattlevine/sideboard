/**
 * The hold, end to end: a real relay with a fake Slack (Web API + Socket Mode),
 * and the desktop's Slack client or Listen on a real socket. Only the agent turn
 * and, where a test says so, one lost frame are stubbed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket as NodeWebSocket, WebSocketServer, type WebSocket } from 'ws';
import { Orchestrator } from '../orchestrator/orchestrator.js';
import { startRelayServer } from '../relay/server.js';
import { readThread, updateThread } from '../store/thread-store.js';
import { runSlackListen, type SlackListenOptions } from './listen.js';
import { runSlackRelayClient } from './relay-client.js';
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

/** A real relay, and a Mac that can connect to it and go back to sleep. */
async function harness(macs: Array<() => Promise<void>>, claimTimeoutMs?: number) {
  const slack = await fakeSlack();
  const hub = new SlackRelayHub({
    fetchImpl: slack.fetchImpl,
    onLog: () => undefined,
    claimTimeoutMs,
  });
  const relay = await startRelayServer({
    appToken: 'xapp-test',
    port: 0,
    host: '127.0.0.1',
    hub,
    fetchImpl: slack.fetchImpl,
    onLog: () => undefined,
  });
  await slack.connected();
  upsertSlackWorkspace({
    team_id: 'T1',
    team_name: 'Team',
    bot_token: 'xoxb-bot',
    user_token: 'xoxp-user',
    user_id: 'Umatt',
    connected_at: new Date().toISOString(),
  });

  const wake = (opts: Partial<SlackListenOptions> = {}) => {
    const stop = new AbortController();
    const done = runSlackListen({
      relayUrl: relay.url,
      signal: stop.signal,
      fetchImpl: slack.fetchImpl,
      addReaction: async () => undefined,
      onLog: () => undefined,
      ...opts,
    });
    const sleep = async () => {
      macs.splice(macs.indexOf(sleep), 1);
      stop.abort();
      await done;
      await vi.waitFor(() => expect(hub.listSessions()).toEqual([]));
    };
    macs.push(sleep);
    return sleep;
  };
  /** The Mac connects once (the relay learns the bot token), then sleeps. */
  const connectOnce = async () => {
    const sleep = wake();
    await vi.waitFor(() => expect(hub.listSessions()).toHaveLength(1));
    await sleep();
  };
  return { slack, hub, relay, wake, connectOnce };
}

describe('Slack messages held while every Mac is asleep', () => {
  let running: Awaited<ReturnType<typeof harness>> | null = null;
  const macs: Array<() => Promise<void>> = [];
  const start = async (claimTimeoutMs?: number) =>
    (running = await harness(macs, claimTimeoutMs));

  afterEach(async () => {
    await Promise.all([...macs].map((sleep) => sleep()));
    await running?.relay.close();
    await running?.slack.close();
    running = null;
    vi.restoreAllMocks();
  });

  it('runs each one once when a Mac registers, after telling Slack it is held', async () => {
    const prompts = stubAgent();
    const { slack, hub, wake, connectOnce } = await start();
    await connectOnce();

    slack.send('message', 'D1', 'check the build');
    slack.send('app_mention', 'C1', '<@Bbot> first mention');
    slack.send('app_mention', 'C1', '<@Bbot> second mention');
    await vi.waitFor(() => expect(slack.posts).toHaveLength(3));
    expect(slack.posts[0]!.text).toContain('holding this message');
    expect(slack.posts[2]!.text).toContain('3 waiting');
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
      await vi.waitFor(() => expect(slack.posts.map((p) => p.text).join('\n')).toContain(answer), {
        timeout: 10_000,
      });
    }

    await sleepAgain();
    wake();
    await vi.waitFor(() => expect(hub.listSessions()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(prompts).toHaveLength(3);
  }, 30_000);

  it('gives the lead held DMs in arrival order when a reaction is slow', async () => {
    const prompts = stubAgent();
    const { slack, wake, connectOnce } = await start();
    await connectOnce();
    slack.send('message', 'D1', 'first');
    slack.send('message', 'D1', 'second');
    await vi.waitFor(() => expect(slack.posts).toHaveLength(2));

    wake({
      addReaction: async (msg) => {
        if (msg.text === 'first') await new Promise((resolve) => setTimeout(resolve, 300));
      },
    });
    await vi.waitFor(() => expect(prompts).toHaveLength(2), { timeout: 10_000 });
    expect(prompts).toEqual(['Slack DM\n\nfirst', 'Slack DM\n\nsecond']);
  }, 30_000);

  it('drops held mentions still queued on the Mac when stop arrives', async () => {
    const prompts = stubAgent();
    let finishFirst = () => {};
    const first = new Promise<void>((resolve) => (finishFirst = resolve));
    vi.mocked(Orchestrator.prototype.waitForTurn).mockImplementation(async (id) => {
      if (prompts.at(-1)?.endsWith('long job')) await first;
      return readThread(id)!;
    });
    const { slack, wake, connectOnce } = await start();
    await connectOnce();
    slack.send('app_mention', 'C1', '<@Bbot> long job');
    slack.send('app_mention', 'C1', '<@Bbot> queued job');
    await vi.waitFor(() => expect(slack.posts).toHaveLength(2));

    const reached: string[] = [];
    wake({
      addReaction: async (msg) => {
        reached.push(msg.text);
      },
    });
    await vi.waitFor(() => expect(prompts).toHaveLength(1), { timeout: 10_000 });
    slack.send('app_mention', 'C1', '<@Bbot> stop');
    await vi.waitFor(() => expect(reached).toContain('stop'));
    finishFirst();
    await vi.waitFor(() => expect(slack.posts.map((p) => p.text).join('\n')).toMatch(/stopped/i), {
      timeout: 10_000,
    });
    expect(prompts).toEqual(['Slack @mention\n\nlong job']);
  }, 30_000);

  it('runs a live message once when its claim is lost on a new connection', async () => {
    const { slack, hub, relay } = await start(1_000);
    const handled: string[] = [];
    let dropped = 0;
    class LosesFirstClaim extends NodeWebSocket {
      override send(data: Parameters<NodeWebSocket['send']>[0]) {
        if (!dropped && String(data).includes('"type":"claim"')) {
          dropped += 1;
          return;
        }
        super.send(data);
      }
    }
    const stop = new AbortController();
    const done = runSlackRelayClient({
      url: relay.url,
      deviceId: 'dev',
      deviceLabel: 'Personal',
      workspaces: [{ teamId: 'T1', userId: 'Umatt', botToken: 'xoxb-bot', userToken: 'xoxp-user' }],
      signal: stop.signal,
      WebSocketImpl: LosesFirstClaim as never,
      onEvent: (msg) => {
        handled.push(msg.text);
      },
    });
    macs.push(async function sleep() {
      macs.splice(macs.indexOf(sleep), 1);
      stop.abort();
      await done;
    });
    await vi.waitFor(() => expect(hub.listSessions()).toHaveLength(1));

    slack.send('message', 'D1', 'only once');
    // The relay gives up on the claim, holds the message, and the client reconnects.
    await vi.waitFor(() => expect(slack.posts).toHaveLength(1), { timeout: 10_000 });
    await vi.waitFor(() => expect(hub.listSessions()).toHaveLength(1), { timeout: 10_000 });
    await vi.waitFor(() => expect(handled).toContain('only once'), { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(dropped).toBe(1);
    expect(handled).toEqual(['only once']);
  }, 30_000);
});
