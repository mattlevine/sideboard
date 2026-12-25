import { describe, expect, it, vi } from 'vitest';
import type { AgentKind, Thread, ThreadMessage } from '../types/thread.js';
import { requireAgent } from '../detect/detect.js';
import { crossAgentReviewEnabled } from '../store/app-settings.js';
import { listThreads } from '../store/thread-store.js';
import {
  chooseReviewAgent,
  reviewAuthor,
  reviewerOrder,
  selectReviewAgent,
  type ReviewAgentRef,
} from './review-agent.js';

vi.mock('../detect/detect.js', () => ({ requireAgent: vi.fn() }));
vi.mock('../store/app-settings.js', () => ({ crossAgentReviewEnabled: vi.fn(() => true) }));
vi.mock('../store/thread-store.js', () => ({ listThreads: vi.fn(() => []) }));
vi.mock('../threads/chat-tabs.js', () => ({
  sameWorktreePath: (a: string, b: string) => a === b,
}));

const ALL: AgentKind[] = ['claude', 'codex', 'cursor', 'opencode'];

function available(...agents: AgentKind[]) {
  return vi.fn(async (agent: AgentKind) => agents.includes(agent));
}

async function pick(author: ReviewAgentRef, agents: AgentKind[] = ALL) {
  return selectReviewAgent({ author, isAvailable: available(...agents) });
}

function chat(
  id: string,
  agent: AgentKind,
  opts: {
    createdAt?: string;
    title?: string;
    messages?: ThreadMessage[];
    status?: Thread['status'];
    branchName?: string;
  } = {},
): Thread {
  return {
    id,
    agent,
    title: opts.title ?? id,
    status: opts.status ?? 'idle',
    worktreePath: '/wt',
    repoPath: '/repo',
    branchName: opts.branchName ?? 'matt/task',
    sourceType: 'branch',
    createdAt: opts.createdAt ?? '2026-12-01T00:00:00Z',
    messages: opts.messages ?? [],
  } as unknown as Thread;
}

function commitMessage(ts: string, command = 'git commit -m "feat: x"'): ThreadMessage {
  return {
    role: 'agent',
    text: '',
    ts,
    parts: [{ type: 'tool', id: 't', name: 'Bash', input: { command }, status: 'done' }],
  };
}

describe('selectReviewAgent', () => {
  it('Claude-authored changes review on Codex and say why', async () => {
    const choice = await pick({ agent: 'claude' });
    expect(choice.agent).toBe('codex');
    expect(choice.note).toBe(
      'Reviewing on Codex, a different agent from Claude, which wrote these changes.',
    );
  });

  it('Codex-authored changes review on Claude', async () => {
    const choice = await pick({ agent: 'codex' });
    expect(choice.agent).toBe('claude');
    expect(choice.note).toContain('a different agent from Codex');
  });

  it.each<[ReviewAgentRef, string]>([
    [{ agent: 'cursor' }, 'Grok Build'],
    [{ agent: 'opencode' }, 'OpenCode'],
    [{ agent: 'brightsy' }, 'Brightsy'],
    [{ agent: 'acp', acpHarness: 'copilot' }, 'Copilot CLI'],
  ])('other authors (%o) review on Claude', async (author, label) => {
    const choice = await pick(author);
    expect(choice.agent).toBe('claude');
    expect(choice.note).toContain(`a different agent from ${label}`);
  });

  it('skips an agent that is not installed or signed in', async () => {
    expect(await pick({ agent: 'claude' }, ['claude', 'opencode'])).toMatchObject({
      agent: 'opencode',
    });
    expect(await pick({ agent: 'cursor' }, ['cursor', 'codex'])).toMatchObject({
      agent: 'codex',
    });
  });

  it('falls back to the author agent with a note when it is the only one available', async () => {
    const isAvailable = available('claude');
    const choice = await selectReviewAgent({ author: { agent: 'claude' }, isAvailable });
    expect(choice.agent).toBe('claude');
    expect(choice.note).toBe(
      'Reviewing on Claude, the agent that wrote these changes: no other agent is installed and signed in.',
    );
    // Never probes the author's own agent.
    expect(isAvailable.mock.calls.map(([a]) => a)).toEqual(['codex', 'cursor', 'opencode']);
  });

  it('keeps an ACP author harness on fallback', async () => {
    const choice = await pick({ agent: 'acp', acpHarness: 'copilot' }, []);
    expect(choice).toMatchObject({ agent: 'acp', acpHarness: 'copilot' });
    expect(choice.note).toContain('Reviewing on Copilot CLI, the agent that wrote');
  });

});

describe('chooseReviewAgent', () => {
  it('returns null and probes nothing when the setting is off', async () => {
    vi.mocked(requireAgent).mockClear();
    vi.mocked(crossAgentReviewEnabled).mockReturnValueOnce(false);
    const writer = chat('a', 'claude');
    expect(await chooseReviewAgent(writer, [writer])).toBeNull();
    expect(requireAgent).not.toHaveBeenCalled();
  });

  it('finds an archived authoring chat on this workspace, so the reviewer differs from it', async () => {
    const authoring = chat('gone', 'claude', {
      status: 'archived',
      messages: [commitMessage('2026-12-02T00:00:00Z')],
    });
    const oldWorkspace = chat('older', 'opencode', {
      status: 'archived',
      branchName: 'matt/earlier-task',
      messages: [commitMessage('2026-12-03T00:00:00Z')],
    });
    vi.mocked(listThreads).mockReturnValueOnce([authoring, oldWorkspace]);
    vi.mocked(requireAgent).mockResolvedValueOnce({} as never);
    const live = chat('live', 'codex', { createdAt: '2026-12-04T00:00:00Z' });
    const choice = await chooseReviewAgent(live, [live]);
    expect(choice?.agent).toBe('codex');
    expect(choice?.note).toContain('a different agent from Claude');
  });

  it('probes with requireAgent when the setting is on', async () => {
    vi.mocked(requireAgent).mockResolvedValueOnce({} as never);
    const writer = chat('a', 'claude');
    expect((await chooseReviewAgent(writer, [writer]))?.agent).toBe('codex');
    expect(requireAgent).toHaveBeenCalledWith('codex');
  });
});

describe('reviewerOrder', () => {
  it('never lists the author', () => {
    for (const author of ALL) expect(reviewerOrder(author)).not.toContain(author);
    expect(reviewerOrder('claude')[0]).toBe('codex');
    expect(reviewerOrder('codex')[0]).toBe('claude');
  });
});

describe('reviewAuthor', () => {
  it('is the chat that made the latest commit', () => {
    const first = chat('a', 'claude', {
      createdAt: '2026-12-01T00:00:00Z',
      messages: [commitMessage('2026-12-02T00:00:00Z')],
    });
    const second = chat('b', 'cursor', {
      createdAt: '2026-12-01T01:00:00Z',
      messages: [commitMessage('2026-12-03T00:00:00Z', 'git -C /tmp/wt commit -am fix')],
    });
    expect(reviewAuthor(first, [first, second])).toEqual({ agent: 'cursor' });
  });

  it('is the workspace first agent when no chat committed', () => {
    const later = chat('b', 'codex', { createdAt: '2026-12-02T00:00:00Z' });
    const first = chat('a', 'claude', { createdAt: '2026-12-01T00:00:00Z' });
    expect(reviewAuthor(later, [later, first])).toEqual({ agent: 'claude' });
  });

  it('ignores Review chats', () => {
    const review = chat('r', 'codex', {
      title: 'Review',
      createdAt: '2026-11-01T00:00:00Z',
      messages: [commitMessage('2026-12-05T00:00:00Z')],
    });
    const writer = chat('w', 'claude', { createdAt: '2026-12-01T00:00:00Z' });
    expect(reviewAuthor(writer, [review, writer])).toEqual({ agent: 'claude' });
  });

  it('counts an archived chat that made the latest commit', () => {
    const live = chat('live', 'claude', { createdAt: '2026-12-01T00:00:00Z' });
    const archived = chat('gone', 'codex', {
      status: 'archived',
      createdAt: '2026-12-01T01:00:00Z',
      messages: [commitMessage('2026-12-02T00:00:00Z')],
    });
    expect(reviewAuthor(live, [live, archived])).toEqual({ agent: 'codex' });
  });

  it('falls back to the first live chat, not an archived one, when no chat committed', () => {
    const archived = chat('gone', 'codex', { status: 'archived', createdAt: '2026-11-01T00:00:00Z' });
    const live = chat('live', 'claude', { createdAt: '2026-12-01T00:00:00Z' });
    expect(reviewAuthor(live, [live, archived])).toEqual({ agent: 'claude' });
  });
});
