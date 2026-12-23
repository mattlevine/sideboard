import { afterEach, describe, expect, it, vi } from 'vitest';
import { SlackRelayHub } from './relay-hub.js';
import type { SlackInboundMessage } from './socket-mode.js';

function fakeSocket() {
  const sent: string[] = [];
  return {
    sent,
    socket: {
      send: (data: string) => {
        sent.push(data);
      },
      close: vi.fn(),
    },
  };
}

describe('SlackRelayHub', () => {
  it('answers ping with pong', async () => {
    const { socket, sent } = fakeSocket();
    const hub = new SlackRelayHub();
    await hub.handleClientMessage(socket, { type: 'ping' });
    expect(JSON.parse(sent[0]!)).toEqual({ type: 'pong' });
  });

  it('registers with a listen grant and rejects a grant for another user', async () => {
    const { socket, sent } = fakeSocket();
    const hub = new SlackRelayHub({
      authTest: async () => ({ ok: true, team_id: 'T1', user_id: 'Bbot' }),
    });
    hub.setListenGrantVerifier(
      (team, user, grant) => team === 'T1' && user === 'Umatt' && grant === 'grant-1',
    );
    await hub.register(socket, 'T1', 'Uother', 'dev', 'Personal', 'xoxb-bot', '', 'grant-1');
    expect(JSON.parse(sent[0]!)).toMatchObject({
      type: 'error',
      message: 'listen grant was rejected',
    });
    expect(hub.sessionFor('T1', 'Uother', 'dev')).toBeNull();
    sent.length = 0;
    await hub.register(socket, 'T1', 'Umatt', 'dev', 'Personal', 'xoxb-bot', '', 'grant-1');
    expect(JSON.parse(sent[0]!)).toMatchObject({
      type: 'registered',
      teamId: 'T1',
      userId: 'Umatt',
    });
  });

  it('uses a listen grant when the saved user token no longer auths', async () => {
    const { socket, sent } = fakeSocket();
    const hub = new SlackRelayHub({
      authTest: async (token) => {
        if (token.startsWith('xoxp-')) throw new Error('invalid_auth');
        return { ok: true, team_id: 'T1', user_id: 'Bbot' };
      },
    });
    hub.setListenGrantVerifier(
      (team, user, grant) => team === 'T1' && user === 'Umatt' && grant === 'grant-1',
    );
    await hub.register(socket, 'T1', 'Umatt', 'dev', 'Personal', 'xoxb-bot', 'xoxp-dead', 'grant-1');
    expect(JSON.parse(sent[0]!)).toMatchObject({ type: 'registered', userId: 'Umatt' });
  });

  it('rejects register when user token identity does not match claimed user', async () => {
    const { socket, sent } = fakeSocket();
    const hub = new SlackRelayHub({
      authTest: async (token) =>
        token.startsWith('xoxp-')
          ? { ok: true, team_id: 'T1', user_id: 'U_OTHER' }
          : { ok: true, team_id: 'T1', user_id: 'Bbot' },
    });
    await hub.register(socket, 'T1', 'Umatt', 'dev-personal', 'Personal', 'xoxb-bot', 'xoxp-user');
    expect(JSON.parse(sent[0]!)).toMatchObject({
      type: 'error',
      message: expect.stringContaining('does not match'),
    });
    expect(hub.sessionFor('T1', 'Umatt', 'dev-personal')).toBeNull();
  });

  it('rejects register when bot token team does not match', async () => {
    const { socket, sent } = fakeSocket();
    const hub = new SlackRelayHub({
      authTest: async (token) =>
        token.startsWith('xoxp-')
          ? { ok: true, team_id: 'T1', user_id: 'Umatt' }
          : { ok: true, team_id: 'T_OTHER', user_id: 'Bbot' },
    });
    await hub.register(socket, 'T1', 'Umatt', 'dev-personal', 'Personal', 'xoxb-bot', 'xoxp-user');
    expect(JSON.parse(sent[0]!)).toMatchObject({
      type: 'error',
      message: expect.stringContaining('Bot token team_id'),
    });
  });

  it('routes events only to the matching Slack user desktop', async () => {
    const matt = fakeSocket();
    const alice = fakeSocket();
    const hub = new SlackRelayHub({
      authTest: async (token) => {
        if (token.includes('matt-user')) {
          return { ok: true, team_id: 'T1', user_id: 'Umatt' };
        }
        if (token.includes('alice-user')) {
          return { ok: true, team_id: 'T1', user_id: 'Ualice' };
        }
        return { ok: true, team_id: 'T1', user_id: 'Bbot' };
      },
    });
    await hub.register(
      matt.socket,
      'T1',
      'Umatt',
      'matt-mac',
      'Personal',
      'xoxb-bot',
      'xoxp-matt-user',
    );
    await hub.register(
      alice.socket,
      'T1',
      'Ualice',
      'alice-mac',
      'Work',
      'xoxb-bot',
      'xoxp-alice-user',
    );
    expect(JSON.parse(matt.sent[0]!)).toEqual({
      type: 'registered',
      teamId: 'T1',
      userId: 'Umatt',
      deviceId: 'matt-mac',
    });

    const mattEvent: SlackInboundMessage = {
      teamId: 'T1',
      channelId: 'D1',
      ts: '1.0',
      userId: 'Umatt',
      text: 'hello',
      kind: 'dm',
    };
    expect(hub.routeEvent(mattEvent)).toBe(true);
    expect(matt.sent).toHaveLength(2);
    const mattRouted = JSON.parse(matt.sent[1]!);
    expect(mattRouted).toMatchObject({ type: 'event', message: mattEvent });
    expect(typeof mattRouted.eventId).toBe('string');
    expect(alice.sent).toHaveLength(1);

    const aliceEvent: SlackInboundMessage = {
      teamId: 'T1',
      channelId: 'D2',
      ts: '2.0',
      userId: 'Ualice',
      text: 'hi',
      kind: 'dm',
    };
    expect(hub.routeEvent(aliceEvent)).toBe(true);
    expect(alice.sent).toHaveLength(2);
    expect(matt.sent).toHaveLength(2);
  });

  it('fans out to Personal and Work; first claim wins', async () => {
    const personal = fakeSocket();
    const work = fakeSocket();
    const hub = new SlackRelayHub({
      authTest: async (token) =>
        token.startsWith('xoxp-')
          ? { ok: true, team_id: 'T1', user_id: 'Umatt' }
          : { ok: true, team_id: 'T1', user_id: 'Bbot' },
    });
    await hub.register(
      personal.socket,
      'T1',
      'Umatt',
      'personal-id',
      'Personal',
      'xoxb-bot',
      'xoxp-user',
    );
    await hub.register(
      work.socket,
      'T1',
      'Umatt',
      'work-id',
      'Work',
      'xoxb-bot',
      'xoxp-user',
    );

    const event: SlackInboundMessage = {
      teamId: 'T1',
      channelId: 'D1',
      ts: '3.0',
      userId: 'Umatt',
      text: 'which mac?',
      kind: 'dm',
    };
    expect(hub.routeEvent(event)).toBe(true);
    expect(personal.sent).toHaveLength(2);
    expect(work.sent).toHaveLength(2);
    const eventId = JSON.parse(personal.sent[1]!).eventId as string;
    expect(JSON.parse(work.sent[1]!).eventId).toBe(eventId);

    await hub.handleClientMessage(work.socket, { type: 'claim', eventId });
    expect(JSON.parse(work.sent[2]!)).toEqual({ type: 'claim_ok', eventId });

    await hub.handleClientMessage(personal.socket, { type: 'claim', eventId });
    expect(JSON.parse(personal.sent[2]!)).toEqual({ type: 'claim_denied', eventId });
  });

  it('routes Work: prefix only to the Work Mac', async () => {
    const personal = fakeSocket();
    const work = fakeSocket();
    const hub = new SlackRelayHub({
      authTest: async (token) =>
        token.startsWith('xoxp-')
          ? { ok: true, team_id: 'T1', user_id: 'Umatt' }
          : { ok: true, team_id: 'T1', user_id: 'Bbot' },
    });
    await hub.register(
      personal.socket,
      'T1',
      'Umatt',
      'personal-id',
      'Personal',
      'xoxb-bot',
      'xoxp-user',
    );
    await hub.register(
      work.socket,
      'T1',
      'Umatt',
      'work-id',
      'Work',
      'xoxb-bot',
      'xoxp-user',
    );

    expect(
      hub.routeEvent({
        teamId: 'T1',
        channelId: 'D1',
        ts: '4.0',
        userId: 'Umatt',
        text: 'Work: open the PR',
        kind: 'dm',
      }),
    ).toBe(true);
    expect(personal.sent).toHaveLength(1);
    expect(work.sent).toHaveLength(2);
    expect(JSON.parse(work.sent[1]!)).toMatchObject({
      type: 'event',
      message: { text: 'open the PR' },
    });
  });

  it('does not deliver when that Slack user has no desktop online', () => {
    const hub = new SlackRelayHub({
      authTest: async () => ({ ok: true, team_id: 'T1', user_id: 'Umatt' }),
    });
    expect(
      hub.routeEvent({
        teamId: 'T1',
        channelId: 'D1',
        ts: '1.0',
        userId: 'Ualice',
        text: 'hello',
        kind: 'dm',
      }),
    ).toBe(false);
  });

  it('skips events without a Slack user id', () => {
    const hub = new SlackRelayHub({
      authTest: async () => ({ ok: true, team_id: 'T1', user_id: 'Umatt' }),
    });
    expect(
      hub.routeEvent({
        teamId: 'T1',
        channelId: 'D1',
        ts: '1.0',
        text: 'hello',
        kind: 'dm',
      }),
    ).toBe(false);
  });

  it('tells Slack when no Mac is online', async () => {
    const posted: string[] = [];
    const hub = new SlackRelayHub({
      fetchImpl: (async (url, init) => {
        posted.push(`${url} ${String(init?.body ?? '')}`);
        return new Response(JSON.stringify({ ok: true }));
      }) as typeof fetch,
    });
    hub.rememberBot('T1', 'xoxb-bot');
    expect(
      hub.routeEvent({
        teamId: 'T1',
        channelId: 'D1',
        ts: '1.0',
        userId: 'Ualice',
        text: 'hello',
        kind: 'dm',
      }),
    ).toBe(false);
    await vi.waitFor(() => expect(posted.some((p) => p.includes('chat.postMessage'))).toBe(true));
    expect(posted.join(' ')).toContain('No+Sideboard+Mac');
  });

  it('notifies the desktop and drops sessions on uninstall', async () => {
    const matt = fakeSocket();
    const hub = new SlackRelayHub({
      authTest: async (token) =>
        token.startsWith('xoxp-')
          ? { ok: true, team_id: 'T1', user_id: 'Umatt' }
          : { ok: true, team_id: 'T1', user_id: 'Bbot' },
    });
    await hub.register(
      matt.socket,
      'T1',
      'Umatt',
      'matt-mac',
      'Personal',
      'xoxb-bot',
      'xoxp-user',
    );
    hub.uninstallTeam('T1');
    expect(JSON.parse(matt.sent.at(-1)!)).toEqual({ type: 'uninstalled', teamId: 'T1' });
    expect(hub.sessionFor('T1', 'Umatt', 'matt-mac')).toBeNull();
    expect(hub.botTokenFor('T1')).toBeNull();
  });
});

describe('SlackRelayHub holding messages while no Mac is online', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** auth.test reads the user from an `xoxp-<user>` token. */
  function holdingHub() {
    const posts: Array<{ channel: string; text: string; threadTs: string | null }> = [];
    const hub = new SlackRelayHub({
      claimTimeoutMs: 1_000,
      authTest: async (token) => ({
        ok: true,
        team_id: 'T1',
        user_id: token.startsWith('xoxp-') ? token.slice('xoxp-'.length) : 'Bbot',
      }),
      fetchImpl: (async (url, init) => {
        if (String(url).includes('chat.postMessage')) {
          const body = new URLSearchParams(String(init?.body ?? ''));
          posts.push({
            channel: body.get('channel') ?? '',
            text: body.get('text') ?? '',
            threadTs: body.get('thread_ts'),
          });
        }
        return new Response(JSON.stringify({ ok: true }));
      }) as typeof fetch,
    });
    hub.rememberBot('T1', 'xoxb-bot');
    return { hub, posts };
  }

  let ts = 0;
  const dm = (text: string, userId = 'Umatt'): SlackInboundMessage => ({
    teamId: 'T1',
    channelId: 'D1',
    ts: `${++ts}.0`,
    userId,
    text,
    kind: 'dm',
  });

  async function mac(hub: SlackRelayHub, label: string, user = 'Umatt', socket = fakeSocket()) {
    await hub.register(socket.socket, 'T1', user, `${label}-id`, label, 'xoxb-bot', `xoxp-${user}`);
    return socket;
  }

  const events = (m: { sent: string[] }) =>
    m.sent.map((raw) => JSON.parse(raw)).filter((msg) => msg.type === 'event');
  const texts = (m: { sent: string[] }) => events(m).map((e) => e.message.text as string);

  async function claimAll(hub: SlackRelayHub, m: ReturnType<typeof fakeSocket>) {
    for (const e of events(m)) {
      await hub.handleClientMessage(m.socket, { type: 'claim', eventId: e.eventId });
    }
  }

  it('says it is holding, then delivers once and in order to the first Mac', async () => {
    const { hub, posts } = holdingHub();
    expect(hub.routeEvent(dm('one'))).toBe(false);
    hub.routeEvent({ ...dm('two'), kind: 'mention', channelId: 'C1', ts: '50.0' });
    expect(posts).toHaveLength(2);
    expect(posts[0]!.text).toContain('holding this message');
    expect(posts[0]!.text).toContain('up to 24 hours');
    expect(posts[0]!.threadTs).toBeNull();
    expect(posts[1]).toMatchObject({ channel: 'C1', threadTs: '50.0' });
    expect(posts[1]!.text).toContain('2 waiting');

    const first = await mac(hub, 'Personal');
    expect(JSON.parse(first.sent[0]!).type).toBe('registered');
    expect(texts(first)).toEqual(['one', 'two']);
    expect(events(first).every((e) => e.message.held === true)).toBe(true);
    await claimAll(hub, first);

    const second = await mac(hub, 'Work');
    expect(texts(second)).toEqual([]);
    hub.detachSocket(first.socket);
    expect(texts(await mac(hub, 'Personal'))).toEqual([]);
  });

  it('never gives a held message to another user', async () => {
    const { hub } = holdingHub();
    hub.routeEvent(dm('private'));
    const alice = await mac(hub, 'Personal', 'Ualice');
    expect(texts(alice)).toEqual([]);
    expect(texts(await mac(hub, 'Personal'))).toEqual(['private']);
    expect(texts(alice)).toEqual([]);
  });

  it('keeps a labeled message for that Mac', async () => {
    const { hub, posts } = holdingHub();
    hub.routeEvent(dm('Work: open the PR'));
    hub.routeEvent(dm('anywhere'));
    expect(posts[0]!.text).toContain('your Mac named “Work”');

    const personal = await mac(hub, 'Personal');
    expect(texts(personal)).toEqual(['anywhere']);
    await claimAll(hub, personal);
    expect(texts(await mac(hub, 'work'))).toEqual(['open the PR']);
  });

  it('keeps skipping a label that matches none of the online Macs', async () => {
    const { hub, posts } = holdingHub();
    const personal = await mac(hub, 'Personal');
    expect(hub.routeEvent(dm('Work: open the PR'))).toBe(false);
    expect(posts).toEqual([]);
    expect(texts(personal)).toEqual([]);
    expect(texts(await mac(hub, 'Work'))).toEqual([]);
  });

  it('holds 20 per person and says the next one was not held', async () => {
    const { hub, posts } = holdingHub();
    for (let i = 1; i <= 21; i++) hub.routeEvent(dm(`m${i}`));
    hub.routeEvent(dm('alice still has room', 'Ualice'));
    expect(posts[20]!.text).toMatch(/^Not held: I’m already holding 20 messages/);
    expect(posts[21]!.text).toContain('holding this message');

    const got = texts(await mac(hub, 'Personal'));
    expect(got).toHaveLength(20);
    expect(got[0]).toBe('m1');
    expect(got.at(-1)).toBe('m20');
  });

  it('drops a message 24 hours after it arrived', async () => {
    vi.useFakeTimers();
    const { hub } = holdingHub();
    hub.routeEvent(dm('old'));
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    hub.routeEvent(dm('newer'));
    await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000);
    expect(texts(await mac(hub, 'Personal'))).toEqual(['newer']);
  });

  it('holds one Slack post once, even when it arrives twice', async () => {
    const { hub, posts } = holdingHub();
    const message = dm('once');
    hub.routeEvent(message);
    hub.routeEvent({ ...message, kind: 'mention' });
    expect(posts).toHaveLength(1);
    expect(texts(await mac(hub, 'Personal'))).toEqual(['once']);
  });

  it('lets stop cancel what is waiting', async () => {
    const { hub, posts } = holdingHub();
    hub.routeEvent(dm('delete the branch'));
    hub.routeEvent(dm('stop'));
    expect(posts[1]!.text).toContain('Dropped the 1 message I was holding');
    expect(texts(await mac(hub, 'Personal'))).toEqual(['stop']);
  });

  it('holds what a sleeping Mac never claims, and closes its socket', async () => {
    vi.useFakeTimers();
    const { hub, posts } = holdingHub();
    const asleep = await mac(hub, 'Personal');
    expect(hub.routeEvent(dm('while asleep'))).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asleep.socket.close).toHaveBeenCalledWith(4002, 'unresponsive');
    expect(hub.sessionFor('T1', 'Umatt', 'Personal-id')).toBeNull();
    expect(posts.map((p) => p.text).join()).toContain('holding this message');

    const awake = await mac(hub, 'Personal');
    expect(texts(awake)).toEqual(['while asleep']);
    // The sleeping socket's claim arrives late: it must not run there too.
    const [event] = events(asleep);
    await hub.handleClientMessage(asleep.socket, { type: 'claim', eventId: event.eventId });
    expect(asleep.sent.map((raw) => JSON.parse(raw).type)).not.toContain('claim_ok');
  });

  it('keeps a held message when the Mac drops again before claiming it, without repeating itself', async () => {
    const { hub, posts } = holdingHub();
    hub.routeEvent(dm('again'));
    const flaky = await mac(hub, 'Personal');
    hub.detachSocket(flaky.socket);
    expect(posts).toHaveLength(1);
    expect(texts(await mac(hub, 'Personal'))).toEqual(['again']);
  });

  it('hands an unclaimed message to the same Mac when it reconnects, without saying it is held', async () => {
    const { hub, posts } = holdingHub();
    await mac(hub, 'Personal');
    hub.routeEvent(dm('reconnect'));
    expect(texts(await mac(hub, 'Personal'))).toEqual(['reconnect']);
    expect(posts).toEqual([]);
  });

  it('drops every workspace a Mac registered when its socket closes', async () => {
    const hub = new SlackRelayHub({
      authTest: async (token) => ({
        ok: true,
        team_id: token.split('-')[1],
        user_id: token.startsWith('xoxp-') ? 'Umatt' : 'Bbot',
      }),
    });
    const both = fakeSocket();
    for (const team of ['T1', 'T2']) {
      await hub.register(both.socket, team, 'Umatt', 'dev', 'Personal', `xoxb-${team}`, `xoxp-${team}`);
    }
    hub.routeEvent(dm('to the first workspace'));
    const [event] = events(both);
    await hub.handleClientMessage(both.socket, { type: 'claim', eventId: event.eventId });
    expect(JSON.parse(both.sent.at(-1)!).type).toBe('claim_ok');
    hub.detachSocket(both.socket);
    expect(hub.listSessions()).toEqual([]);
  });

  it('forgets held messages when the workspace removes the app', async () => {
    const { hub } = holdingHub();
    hub.routeEvent(dm('gone'));
    hub.uninstallTeam('T1');
    expect(texts(await mac(hub, 'Personal'))).toEqual([]);
  });

  it('lets stop drop waiting work while another Mac is online', async () => {
    const { hub, posts } = holdingHub();
    hub.routeEvent(dm('Work: run X'));
    const personal = await mac(hub, 'Personal');
    hub.routeEvent(dm('stop'));
    expect(texts(personal)).toEqual(['stop']);
    expect(posts.at(-1)!.text).toContain('Dropped the 1 message I was holding');
    expect(texts(await mac(hub, 'Work'))).toEqual([]);
  });

  it('lets a labeled stop drop that Mac’s work even when that Mac is away', async () => {
    const { hub } = holdingHub();
    hub.routeEvent(dm('Work: run X'));
    await mac(hub, 'Personal');
    hub.routeEvent(dm('Work: stop'));
    expect(texts(await mac(hub, 'Work'))).toEqual([]);
  });

  it('lets stop drop work offered to a Mac that never claimed it', async () => {
    vi.useFakeTimers();
    const { hub } = holdingHub();
    const asleep = await mac(hub, 'Personal');
    hub.routeEvent(dm('run X'));
    hub.routeEvent(dm('stop'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asleep.socket.close).toHaveBeenCalled();
    expect(texts(await mac(hub, 'Personal'))).toEqual(['stop']);
  });

  it('counts messages still out to a Mac toward the 20', async () => {
    const { hub, posts } = holdingHub();
    for (let i = 1; i <= 20; i++) hub.routeEvent(dm(`m${i}`));
    const flaky = await mac(hub, 'Personal');
    hub.routeEvent(dm('one more'));
    hub.detachSocket(flaky.socket);
    expect(posts.at(-1)!.text).toMatch(/^Not held/);
    expect(texts(await mac(hub, 'Personal'))).toHaveLength(20);
  });

  it('offers a replayed Slack post once, whether it is out or already claimed', async () => {
    const { hub } = holdingHub();
    const held = dm('held once');
    hub.routeEvent(held);
    const personal = await mac(hub, 'Personal');
    hub.routeEvent(held);
    expect(texts(personal)).toEqual(['held once']);
    await claimAll(hub, personal);
    hub.routeEvent(held);
    const live = dm('live once');
    hub.routeEvent(live);
    hub.routeEvent(live);
    expect(texts(personal)).toEqual(['held once', 'live once']);
  });
});
