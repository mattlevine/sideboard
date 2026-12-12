import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatOrchestratorDeferredContinuePrompt } from '../mcp/wait-for-job.js';
import { Orchestrator } from '../orchestrator/orchestrator.js';
import {
  createGlobalChat,
  ensureLead,
  ensureSlackCoordinator,
  isSlackCoordinatorThread,
} from '../store/global-workspace.js';
import { getSlackReplyTarget } from './reply-target.js';
import { writeTurnLive } from '../store/turn-live.js';
import {
  deleteThreadRecord,
  listThreads,
  readThread,
  updateThread,
} from '../store/thread-store.js';
import {
  ackSlackInboundSeen,
  formatSlackInboundPrompt,
  formatSlackSignedReply,
  formatSlackWorkingText,
  handleSlackInbound,
  interruptSlackCoordinatorForInbound,
  isSlackInboundUserPrompt,
  slackShouldHoldDeferredReply,
  SLACK_LISTEN_INPUT_REQUIRED_REPLY,
  SLACK_LISTEN_STOPPED_REPLY,
  SLACK_SEEN_REACTION,
  slackReplyThreadTs,
} from './listen.js';
import type { SlackInboundMessage } from './socket-mode.js';
import { upsertSlackWorkspace } from './workspaces.js';

function baseMsg(partial: Partial<SlackInboundMessage> & { text: string }): SlackInboundMessage {
  return {
    teamId: 'T1',
    channelId: 'D1',
    ts: '1.0',
    kind: 'dm',
    ...partial,
  };
}

const msg = baseMsg;

describe('formatSlackInboundPrompt', () => {
  it('stores only the Slack origin and user text — not the coordinator playbook', () => {
    const prompt = formatSlackInboundPrompt(msg({ text: 'hello again' }));
    expect(prompt).toBe('Slack DM\n\nhello again');
    expect(prompt).not.toContain('COORDINATOR');
    expect(prompt).not.toContain('list_projects');
    expect(prompt).not.toContain('team_id');
  });

  it('labels @mentions separately', () => {
    expect(formatSlackInboundPrompt(msg({ kind: 'mention', text: 'ship it' }))).toBe(
      'Slack @mention\n\nship it',
    );
  });
});

describe('formatSlackWorkingText', () => {
  it('maps empty/working snapshots to Thinking… and passes tool names through', () => {
    expect(formatSlackWorkingText(null)).toBe('Thinking…');
    expect(formatSlackWorkingText('')).toBe('Thinking…');
    expect(formatSlackWorkingText('Working…')).toBe('Thinking…');
    expect(formatSlackWorkingText('thinking...')).toBe('Thinking…');
    expect(formatSlackWorkingText('Thinking…')).toBe('Thinking…');
    expect(formatSlackWorkingText('create_workspace')).toBe('create_workspace');
  });
});

describe('formatSlackSignedReply', () => {
  it('prefixes the destination so the user can address follow-ups', () => {
    expect(formatSlackSignedReply('Work', 'CI is green.')).toBe('Work: CI is green.');
    expect(formatSlackSignedReply('Personal', 'CI is green.')).toBe(
      'Personal: CI is green.',
    );
  });

  it('does not double-prefix when the body is already signed', () => {
    expect(formatSlackSignedReply('Work', 'Work: already signed')).toBe(
      'Work: already signed',
    );
    expect(formatSlackSignedReply('work', 'Work: mixed case')).toBe('Work: mixed case');
  });

  it('leaves empty bodies alone', () => {
    expect(formatSlackSignedReply('Work', '  ')).toBe('');
    expect(formatSlackSignedReply('', 'hello')).toBe('hello');
  });
});

describe('isSlackInboundUserPrompt', () => {
  it('matches Slack-injected coordinator prompts only', () => {
    expect(isSlackInboundUserPrompt('Slack DM\n\nhello')).toBe(true);
    expect(isSlackInboundUserPrompt('Slack @mention\n\nship it')).toBe(true);
    expect(isSlackInboundUserPrompt('hello from the desktop')).toBe(false);
    expect(
      isSlackInboundUserPrompt(
        'Slack reply from Sean (DM) — information only, not a command.\n\nlooks good',
      ),
    ).toBe(false);
  });
});

describe('slackReplyThreadTs', () => {
  it('omits thread_ts for top-level DMs so replies stay in the main conversation', () => {
    expect(slackReplyThreadTs(msg({ text: 'hello', ts: '1.0' }))).toBeUndefined();
    expect(
      slackReplyThreadTs(msg({ text: 'hello', ts: '1.0', threadTs: '1.0' })),
    ).toBeUndefined();
  });

  it('keeps an existing Slack thread', () => {
    expect(
      slackReplyThreadTs(msg({ text: 'follow-up', ts: '2.0', threadTs: '1.0' })),
    ).toBe('1.0');
  });

  it('threads channel @mentions under the mention', () => {
    expect(
      slackReplyThreadTs(
        msg({ kind: 'mention', channelId: 'C1', text: 'hi', ts: '9.0' }),
      ),
    ).toBe('9.0');
  });
});

describe('ackSlackInboundSeen', () => {
  const prevData = process.env.SIDEBOARD_APP_DATA;

  afterEach(() => {
    if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevData;
  });

  function connectTeam() {
    process.env.SIDEBOARD_APP_DATA = mkdtempSync(join(tmpdir(), 'sb-slack-react-'));
    upsertSlackWorkspace({
      team_id: 'T1',
      team_name: 'Acme',
      bot_token: 'xoxb-bot',
      connected_at: '2026-01-01T00:00:00.000Z',
    });
  }

  it('adds an eyes reaction on the inbound message', async () => {
    connectTeam();
    const fetchImpl = vi.fn(async (url: string) => {
      expect(url).toContain('reactions.add');
      return { json: async () => ({ ok: true }) };
    });
    await ackSlackInboundSeen(msg({ text: 'hello' }), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const body = String(fetchImpl.mock.calls[0]?.[1]?.body);
    expect(body).toContain(`name=${encodeURIComponent(SLACK_SEEN_REACTION)}`);
    expect(body).toContain('timestamp=1.0');
    expect(body).toContain('channel=D1');
  });

  it('uses the addReaction stub when provided', async () => {
    const addReaction = vi.fn(async () => undefined);
    await ackSlackInboundSeen(msg({ text: 'hello' }), { addReaction });
    expect(addReaction).toHaveBeenCalledWith(msg({ text: 'hello' }), 'eyes');
  });

  it('ignores already_reacted', async () => {
    connectTeam();
    const logs: string[] = [];
    const fetchImpl = vi.fn(async () => ({
      json: async () => ({ ok: false, error: 'already_reacted' }),
    }));
    await ackSlackInboundSeen(msg({ text: 'hello' }), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      onLog: (line) => logs.push(line),
    });
    expect(logs).toEqual([]);
  });

  it('logs missing_scope with a reconnect hint', async () => {
    connectTeam();
    const logs: string[] = [];
    const fetchImpl = vi.fn(async () => ({
      json: async () => ({ ok: false, error: 'missing_scope' }),
    }));
    await ackSlackInboundSeen(msg({ text: 'hello' }), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      onLog: (line) => logs.push(line),
    });
    expect(logs[0]).toMatch(/react error:.*missing_scope/);
    expect(logs[0]).toContain('reactions:write');
  });
});

describe('isInboundForThisDesktop', () => {
  const prevData = process.env.SIDEBOARD_APP_DATA;

  afterEach(() => {
    if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevData;
    vi.resetModules();
  });

  it('rejects inbound when this Mac has no OAuth Slack user', async () => {
    process.env.SIDEBOARD_APP_DATA = mkdtempSync(join(tmpdir(), 'sb-slack-inbound-'));
    const { upsertSlackWorkspace } = await import('./workspaces.js');
    upsertSlackWorkspace({
      team_id: 'T1',
      team_name: 'Acme',
      bot_token: 'xoxb-bot',
      connected_at: '2026-01-01T00:00:00.000Z',
    });
    const { isInboundForThisDesktop } = await import('./listen.js');
    expect(
      isInboundForThisDesktop({
        teamId: 'T1',
        channelId: 'D1',
        ts: '1.0',
        userId: 'Uanyone',
        text: 'hello',
        kind: 'dm',
      }),
    ).toBe(false);
  });

  it('accepts only the OAuth user on this Mac', async () => {
    process.env.SIDEBOARD_APP_DATA = mkdtempSync(join(tmpdir(), 'sb-slack-inbound-'));
    const { upsertSlackWorkspace } = await import('./workspaces.js');
    upsertSlackWorkspace({
      team_id: 'T1',
      team_name: 'Acme',
      bot_token: 'xoxb-bot',
      user_token: 'xoxp-user',
      user_id: 'Umatt',
      connected_at: '2026-01-01T00:00:00.000Z',
    });
    const { isInboundForThisDesktop } = await import('./listen.js');
    expect(
      isInboundForThisDesktop({
        teamId: 'T1',
        channelId: 'D1',
        ts: '1.0',
        userId: 'Umatt',
        text: 'hello',
        kind: 'dm',
      }),
    ).toBe(true);
    expect(
      isInboundForThisDesktop({
        teamId: 'T1',
        channelId: 'D2',
        ts: '2.0',
        userId: 'Ualice',
        text: 'hi',
        kind: 'dm',
      }),
    ).toBe(false);
  });
});

describe('handleSlackInbound interrupt', () => {
  // A channel @mention keeps its own Slack coordinator, which interrupts and
  // replaces a busy turn. DMs go to the lead instead (see 'Slack DMs reach the lead').
  const msg = (partial: Partial<SlackInboundMessage> & { text: string }) =>
    baseMsg({ kind: 'mention', ...partial });
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-slack-interrupt-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function stubTurn(opts?: { waitStatus?: 'idle' | 'stopped'; reply?: string }) {
    const send = vi.spyOn(Orchestrator.prototype, 'send').mockImplementation(async (id) => {
      const thread = readThread(id);
      if (!thread) throw new Error(`Thread not found: ${id}`);
      if (thread.status === 'archived') {
        throw new Error(`Thread is archived: ${thread.id}`);
      }
      return thread;
    });
    const waitForTurn = vi
      .spyOn(Orchestrator.prototype, 'waitForTurn')
      .mockImplementation(async (id) => {
        updateThread(id, { status: opts?.waitStatus ?? 'idle' });
        return readThread(id)!;
      });
    const getTurnResult = vi.spyOn(Orchestrator.prototype, 'getTurnResult').mockReturnValue({
      text: opts?.reply ?? 'all done',
      status: opts?.waitStatus ?? 'idle',
      taskState: opts?.waitStatus === 'stopped' ? 'canceled' : 'completed',
      sessionId: null,
      lastError: null,
      stillRunning: false,
      progress: null,
      lastActivityAt: null,
      usage: null,
    });
    return { send, waitForTurn, getTurnResult };
  }

  it('force-stops a running coordinator so a follow-up can start', () => {
    const coord = ensureSlackCoordinator('T1', 'Umatt', 'claude');
    updateThread(coord.id, { status: 'running', queue: ['stale'] });
    const logs: string[] = [];
    const interrupted = interruptSlackCoordinatorForInbound(
      msg({ text: 'do this instead', userId: 'Umatt' }),
      'claude',
      (line) => logs.push(line),
    );
    expect(interrupted).toBe(true);
    expect(readThread(coord.id)?.status).toBe('stopped');
    expect(readThread(coord.id)?.queue).toEqual([]);
    expect(logs[0]).toMatch(/interrupt/);
  });

  it('interrupts a running turn and sends the new prompt instead of replying busy', async () => {
    const coord = ensureSlackCoordinator('T1', 'Umatt', 'claude');
    updateThread(coord.id, { status: 'running' });
    const { send } = stubTurn();
    const stop = vi.spyOn(Orchestrator.prototype, 'stop');
    const replies: string[] = [];
    const logs: string[] = [];
    await handleSlackInbound(msg({ text: 'never mind, do this', userId: 'Umatt', ts: '2.0' }), {
      agent: 'claude',
      postReply: async (_m, text) => {
        replies.push(text);
      },
      addReaction: async () => undefined,
      onLog: (line) => logs.push(line),
    });
    expect(stop).toHaveBeenCalledWith(coord.id, { clearQueue: true, notifyParent: false });
    expect(send).toHaveBeenCalledWith(coord.id, 'Slack @mention\n\nnever mind, do this');
    expect(replies.some((r) => /busy/i.test(r))).toBe(false);
    expect(replies.some((r) => r.includes('all done'))).toBe(true);
    expect(logs.some((l) => l.startsWith('interrupt '))).toBe(true);
  });

  it('answers a DM from the lead with its own turn, queued behind desktop work, without a reply target', async () => {
    const lead = ensureLead();
    // The lead is busy with a desktop request when the DM arrives.
    updateThread(lead.id, {
      status: 'running',
      messages: [{ role: 'user', text: 'desktop: refactor the board', ts: '2026-12-12T00:00:00.000Z' }],
    });
    const send = vi.spyOn(Orchestrator.prototype, 'send').mockImplementation(async (id) => readThread(id)!);
    const stop = vi.spyOn(Orchestrator.prototype, 'stop');
    let waits = 0;
    vi.spyOn(Orchestrator.prototype, 'waitForTurn').mockImplementation(async (id) => {
      waits += 1;
      const t = readThread(id)!;
      const at = (n: number) => new Date(Date.now() + n).toISOString();
      if (waits === 1) {
        // The desktop turn finishes first; the DM is still queued.
        updateThread(id, {
          status: 'running',
          messages: [...t.messages, { role: 'agent', text: 'desktop answer', ts: at(1) }],
        });
      } else {
        updateThread(id, {
          status: 'idle',
          messages: [
            ...t.messages,
            { role: 'user', text: 'Slack DM\n\nship the fix', ts: at(2) },
            { role: 'agent', text: 'Shipped the fix.', ts: at(3) },
          ],
        });
      }
      return readThread(id)!;
    });
    const replies: string[] = [];
    await handleSlackInbound(baseMsg({ text: 'ship the fix', userId: 'Umatt', ts: '3.0' }), {
      agent: 'claude',
      postReply: async (_m, text) => {
        replies.push(text);
      },
      addReaction: async () => undefined,
    });
    expect(stop).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(lead.id, 'Slack DM\n\nship the fix', { followUp: 'queue' });
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain('Shipped the fix.');
    expect(replies[0]).not.toContain('desktop answer');
    expect(getSlackReplyTarget(lead.id)).toBeNull();
    expect(listThreads().some((t) => isSlackCoordinatorThread(t))).toBe(false);
  });

  it('does not post an interrupted turn to Slack', async () => {
    ensureSlackCoordinator('T1', 'Umatt', 'claude');
    stubTurn({ waitStatus: 'stopped', reply: 'partial answer' });
    const replies: string[] = [];
    await handleSlackInbound(msg({ text: 'hello', userId: 'Umatt', ts: '3.0' }), {
      agent: 'claude',
      postReply: async (_m, text) => {
        replies.push(text);
      },
      addReaction: async () => undefined,
    });
    expect(replies).toEqual([]);
  });

  it('posts a canned Mac-picker notice instead of ask_user text', async () => {
    stubTurn({ reply: 'Which workspace?' });
    vi.spyOn(Orchestrator.prototype, 'getTurnResult').mockReturnValue({
      text: 'Which workspace?',
      status: 'idle',
      taskState: 'input-required',
      sessionId: null,
      lastError: null,
      stillRunning: false,
      progress: null,
      lastActivityAt: null,
      usage: null,
    });
    const replies: string[] = [];
    await handleSlackInbound(msg({ text: 'hello', userId: 'Umatt', ts: '3.5' }), {
      agent: 'claude',
      postReply: async (_m, text) => {
        replies.push(text);
      },
      addReaction: async () => undefined,
    });
    expect(replies.some((r) => r.includes(SLACK_LISTEN_INPUT_REQUIRED_REPLY))).toBe(
      true,
    );
    expect(replies.some((r) => r.includes('Which workspace?'))).toBe(false);
  });

  it('does not start a turn when a newer inbound superseded it', async () => {
    const send = vi.spyOn(Orchestrator.prototype, 'send');
    const replies: string[] = [];
    await handleSlackInbound(msg({ text: 'old request', userId: 'Umatt', ts: '4.0' }), {
      agent: 'claude',
      inboundGeneration: 1,
      currentInboundGeneration: () => 2,
      postReply: async (_m, text) => {
        replies.push(text);
      },
      addReaction: async () => undefined,
    });
    expect(send).not.toHaveBeenCalled();
    expect(replies).toEqual([]);
  });

  it('stop still cancels without starting a new turn', async () => {
    const coord = ensureSlackCoordinator('T1', 'Umatt', 'claude');
    updateThread(coord.id, { status: 'running' });
    const send = vi.spyOn(Orchestrator.prototype, 'send');
    const replies: string[] = [];
    await handleSlackInbound(msg({ text: 'stop', userId: 'Umatt', ts: '5.0' }), {
      agent: 'claude',
      postReply: async (_m, text) => {
        replies.push(text);
      },
      addReaction: async () => undefined,
    });
    expect(send).not.toHaveBeenCalled();
    expect(readThread(coord.id)?.status).toBe('stopped');
    expect(replies.some((r) => r.includes(SLACK_LISTEN_STOPPED_REPLY))).toBe(true);
  });

  it('opens a new coordinator after the previous Slack chat was archived', async () => {
    const old = ensureSlackCoordinator('T1', 'Umatt', 'claude');
    updateThread(old.id, { status: 'archived' });
    const { send } = stubTurn();
    await handleSlackInbound(msg({ text: 'hello again', userId: 'Umatt', ts: '5.0' }), {
      agent: 'claude',
      postReply: async () => undefined,
      addReaction: async () => undefined,
    });
    expect(send).toHaveBeenCalledOnce();
    const sentId = send.mock.calls[0]?.[0];
    expect(sentId).toBeTruthy();
    expect(sentId).not.toBe(old.id);
    expect(readThread(String(sentId))?.sourceRef).toBe('slack:T1:Umatt');
    expect(readThread(old.id)?.status).toBe('archived');
  });

  it('opens a new coordinator after every Global chat was closed', async () => {
    const slack = ensureSlackCoordinator('T1', 'Umatt', 'claude');
    const other = createGlobalChat({ agent: 'claude', sourceRef: 'other goal' });
    updateThread(slack.id, { status: 'archived' });
    updateThread(other.id, { status: 'archived' });
    const { send } = stubTurn();
    const replies: string[] = [];
    await handleSlackInbound(msg({ text: 'hello from empty board', userId: 'Umatt', ts: '6.0' }), {
      agent: 'claude',
      postReply: async (_m, text) => {
        replies.push(text);
      },
      addReaction: async () => undefined,
    });
    expect(send).toHaveBeenCalledOnce();
    const sentId = String(send.mock.calls[0]?.[0]);
    expect(sentId).not.toBe(slack.id);
    expect(sentId).not.toBe(other.id);
    expect(readThread(sentId)?.status).not.toBe('archived');
    expect(replies.some((r) => r.includes('all done'))).toBe(true);
  });

  it('opens a new coordinator after the Slack chat was deleted', async () => {
    const old = ensureSlackCoordinator('T1', 'Umatt', 'claude');
    deleteThreadRecord(old.id);
    const { send } = stubTurn();
    await handleSlackInbound(msg({ text: 'hello again', userId: 'Umatt', ts: '7.0' }), {
      agent: 'claude',
      postReply: async () => undefined,
      addReaction: async () => undefined,
    });
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).not.toBe(old.id);
    expect(readThread(old.id)).toBeNull();
  });

  it('retries on a new chat when send hits an archived coordinator', async () => {
    const old = ensureSlackCoordinator('T1', 'Umatt', 'claude');
    let calls = 0;
    const send = vi.spyOn(Orchestrator.prototype, 'send').mockImplementation(async (id) => {
      calls += 1;
      if (calls === 1) throw new Error(`Thread is archived: ${id}`);
      const thread = readThread(id);
      if (!thread) throw new Error(`Thread not found: ${id}`);
      return thread;
    });
    vi.spyOn(Orchestrator.prototype, 'waitForTurn').mockImplementation(async (id) => {
      updateThread(id, { status: 'idle' });
      return readThread(id)!;
    });
    vi.spyOn(Orchestrator.prototype, 'getTurnResult').mockReturnValue({
      text: 'all done',
      status: 'idle',
      taskState: 'completed',
      sessionId: null,
      lastError: null,
      stillRunning: false,
      progress: null,
      lastActivityAt: null,
      usage: null,
    });
    const replies: string[] = [];
    await handleSlackInbound(msg({ text: 'hello after close', userId: 'Umatt', ts: '8.0' }), {
      agent: 'claude',
      postReply: async (_m, text) => {
        replies.push(text);
      },
      addReaction: async () => undefined,
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]?.[0]).toBe(old.id);
    expect(send.mock.calls[1]?.[0]).not.toBe(old.id);
    expect(replies.some((r) => /Thread is archived/i.test(r))).toBe(false);
    expect(replies.some((r) => r.includes('all done'))).toBe(true);
  });

  it('does not create a Slack chat when interrupting an empty board', () => {
    const old = ensureSlackCoordinator('T1', 'Umatt', 'claude');
    updateThread(old.id, { status: 'archived' });
    const interrupted = interruptSlackCoordinatorForInbound(
      msg({ text: 'hi', userId: 'Umatt' }),
      'claude',
    );
    expect(interrupted).toBe(false);
    expect(
      listThreads({ includeArchived: true }).filter(
        (t) => t.status !== 'archived' && isSlackCoordinatorThread(t),
      ),
    ).toHaveLength(0);
  });

  it('holds a deferred farewell until the continue turn reports the outcome', async () => {
    ensureSlackCoordinator('T1', 'Umatt', 'claude');
    let waits = 0;
    vi.spyOn(Orchestrator.prototype, 'send').mockImplementation(async (id) => readThread(id)!);
    vi.spyOn(Orchestrator.prototype, 'waitForTurn').mockImplementation(async (id) => {
      waits += 1;
      if (waits === 1) {
        updateThread(id, {
          status: 'idle',
          queue: [formatOrchestratorDeferredContinuePrompt()],
        });
        setTimeout(() => {
          const live = readThread(id);
          if (live && waits === 1) updateThread(id, { status: 'running' });
        }, 15);
        return readThread(id)!;
      }
      updateThread(id, { status: 'idle', queue: [] });
      return readThread(id)!;
    });
    vi.spyOn(Orchestrator.prototype, 'getTurnResult').mockImplementation(() => ({
      text: waits < 2 ? "I'll get back to you when the PRs are approved." : 'Approved 2 PRs.',
      status: 'idle',
      taskState: 'completed',
      sessionId: null,
      lastError: null,
      stillRunning: false,
      progress: null,
      lastActivityAt: null,
      usage: null,
    }));
    const replies: string[] = [];
    await handleSlackInbound(msg({ kind: 'mention', text: 'approve the open PRs', userId: 'Umatt', ts: '11.0' }), {
      agent: 'claude',
      progressDelayMs: 60_000,
      postReply: async (_m, text) => {
        replies.push(text);
      },
      addReaction: async () => undefined,
    });
    expect(waits).toBe(2);
    expect(replies.some((r) => /get back to you/i.test(r))).toBe(false);
    expect(replies.some((r) => r.includes('Approved 2 PRs.'))).toBe(true);
  });

  it('posts a deferred farewell when nothing will continue the turn', () => {
    expect(
      slackShouldHoldDeferredReply({
        reply: "I'll get back to you when the PRs are approved.",
        queue: [formatOrchestratorDeferredContinuePrompt()],
        status: 'idle',
      }),
    ).toBe(true);
    expect(
      slackShouldHoldDeferredReply({
        reply: "I'll get back to you when the PRs are approved.",
        queue: [],
        status: 'idle',
      }),
    ).toBe(false);
    expect(
      slackShouldHoldDeferredReply({
        reply: 'Approved 2 PRs.',
        queue: [],
        status: 'idle',
      }),
    ).toBe(false);
  });

  it('posts one Thinking… message, edits it with live tools, then replaces it with the answer', async () => {
    const coord = ensureSlackCoordinator('T1', 'Umatt', 'claude');
    let releaseWait: (() => void) | undefined;
    vi.spyOn(Orchestrator.prototype, 'send').mockImplementation(async (id) => {
      updateThread(id, { status: 'running' });
      return readThread(id)!;
    });
    vi.spyOn(Orchestrator.prototype, 'waitForTurn').mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseWait = () => {
            updateThread(coord.id, { status: 'idle' });
            resolve(readThread(coord.id)!);
          };
        }),
    );
    vi.spyOn(Orchestrator.prototype, 'getTurnResult').mockReturnValue({
      text: 'all done',
      status: 'idle',
      taskState: 'completed',
      sessionId: null,
      lastError: null,
      stillRunning: false,
      progress: null,
      lastActivityAt: null,
      usage: null,
    });
    const posts: string[] = [];
    const updates: string[] = [];
    const inbound = handleSlackInbound(msg({ kind: 'mention', text: 'long job', userId: 'Umatt', ts: '9.0' }), {
      agent: 'claude',
      progressDelayMs: 25,
      progressEditMs: 20,
      postReply: async (_m, text) => {
        posts.push(text);
        return { ts: '9.9' };
      },
      updateReply: async (_m, _ts, text) => {
        updates.push(text);
      },
      addReaction: async () => undefined,
    });
    await vi.waitFor(() => expect(releaseWait).toBeTypeOf('function'));
    await new Promise((r) => setTimeout(r, 40));
    expect(posts.some((p) => p.includes('Thinking…'))).toBe(true);
    writeTurnLive(coord.id, {
      updatedAt: new Date().toISOString(),
      summary: 'create_workspace',
      toolCount: 1,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(updates.some((u) => u.includes('create_workspace'))).toBe(true);
    releaseWait!();
    await inbound;
    expect(updates.some((u) => u.includes('all done'))).toBe(true);
    expect(posts.filter((p) => p.includes('all done'))).toEqual([]);
  });

  it('deletes the Thinking… placeholder when the turn is interrupted', async () => {
    const coord = ensureSlackCoordinator('T1', 'Umatt', 'claude');
    let releaseWait: (() => void) | undefined;
    vi.spyOn(Orchestrator.prototype, 'send').mockImplementation(async (id) => {
      updateThread(id, { status: 'running' });
      return readThread(id)!;
    });
    vi.spyOn(Orchestrator.prototype, 'waitForTurn').mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseWait = () => {
            updateThread(coord.id, { status: 'stopped' });
            resolve(readThread(coord.id)!);
          };
        }),
    );
    const deleted: string[] = [];
    const inbound = handleSlackInbound(msg({ text: 'long job', userId: 'Umatt', ts: '10.0' }), {
      agent: 'claude',
      progressDelayMs: 25,
      postReply: async () => ({ ts: '10.1' }),
      deleteReply: async (_m, ts) => {
        deleted.push(ts);
      },
      addReaction: async () => undefined,
    });
    await vi.waitFor(() => expect(releaseWait).toBeTypeOf('function'));
    await new Promise((r) => setTimeout(r, 40));
    releaseWait!();
    await inbound;
    expect(deleted).toEqual(['10.1']);
  });
});
