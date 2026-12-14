import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createGlobalChat } from '../store/global-workspace.js';
import { ensureLeadAgent, saveLeadAnswersWorkerAsks } from '../store/lead-agent.js';
import type { Thread } from '../types/thread.js';
import type { AgentBlock } from '../types/agent-block.js';
import { LEAD_ANSWER_NOTE, PLAN_QUESTION_ANSWERS_PREFIX, type PlanQuestion } from '../plan/ask-user.js';
import { OUTBOUND_DRAFT_ASKS } from '../store/outbound-autonomy.js';
import { registerLeadAnswerAsk, runAnswerAsk, workspaceUnderCaller, type AnswerAskDeps } from './answer-ask-tool.js';

let n = 0;
function row(id: string, over: Partial<Thread> = {}): Thread {
  n += 1;
  return {
    id,
    title: id,
    status: 'idle',
    sourceType: 'orchestration',
    sourceRef: `goal ${id}`,
    repoPath: '__global__',
    worktreePath: '/data/global',
    branchName: 'global',
    parentThreadId: null,
    createdAt: `2026-12-01T00:00:${String(n).padStart(2, '0')}.000Z`,
    updatedAt: '2026-12-01T00:00:00.000Z',
    agent: 'claude',
    messages: [],
    queue: [],
    ...(over.parentThreadId && (over.sourceType ?? 'orchestration') === 'orchestration' ? { subOrchestrator: true } : {}),
    ...over,
  } as Thread;
}
const ws = (id: string, parent: string | null, over: Partial<Thread> = {}) =>
  row(id, { sourceType: 'pr', repoPath: '/repo', worktreePath: `/wt/${id}`, parentThreadId: parent, ...over });

const plain: PlanQuestion[] = [
  { question: 'Which database?', header: 'DB', options: [{ label: 'Postgres' }, { label: 'SQLite' }] },
];

function asking(questions: PlanQuestion[], source: AgentBlock['source'] = 'ask_user'): Partial<Thread> {
  return {
    agentBlock: { reason: questions[0]!.question, source, at: '2026-12-14T10:00:00.000Z', questions },
    messages: [{ role: 'user', text: 'go', ts: '2026-12-14T09:00:00.000Z' }] as Thread['messages'],
  };
}

function setup(threads: Thread[], over: Partial<AnswerAskDeps> = {}) {
  const send = vi.fn(async () => undefined);
  const deps: AnswerAskDeps = {
    getThread: (id) => threads.find((t) => t.id === id),
    getThreads: () => threads,
    callerId: 'lead',
    isLead: (id) => id === 'lead',
    enabled: () => true,
    send,
    ...over,
  };
  return { deps, send };
}

describe('workspaceUnderCaller', () => {
  it('includes workspaces of sub-orchestrators and nothing outside', () => {
    const threads = [row('lead'), row('sub', { parentThreadId: 'lead' }), row('peer'), ws('w1', 'lead'), ws('w2', 'sub'), ws('w3', 'peer')];
    expect(workspaceUnderCaller(threads, 'lead', 'w1')).toBe(true);
    expect(workspaceUnderCaller(threads, 'lead', 'w2')).toBe(true);
    expect(workspaceUnderCaller(threads, 'lead', 'w3')).toBe(false);
    expect(workspaceUnderCaller(threads, 'lead', 'sub')).toBe(false);
  });
});

describe('runAnswerAsk', () => {
  it('answers a plain question with the formatted reply, marked as from the Lead', async () => {
    const { deps, send } = setup([row('lead'), row('sub', { parentThreadId: 'lead' }), ws('w', 'sub', asking(plain))]);
    const out = await runAnswerAsk({ ref: 'w', answers: ['postgres'] }, deps);
    expect(out).toMatchObject({ ok: true, chatId: 'w', answered: 1 });
    const [id, text] = send.mock.calls[0]! as unknown as [string, string];
    expect(id).toBe('w');
    expect(text.startsWith(PLAN_QUESTION_ANSWERS_PREFIX)).toBe(true);
    expect(text).toContain('→ Postgres');
    expect(text.endsWith(LEAD_ANSWER_NOTE)).toBe(true);
  });

  it('refuses while the switch is off', async () => {
    const { deps, send } = setup([row('lead'), ws('w', 'lead', asking(plain))], { enabled: () => false });
    const out = await runAnswerAsk({ ref: 'w', answers: ['Postgres'] }, deps);
    expect(out.ok).toBe(false);
    expect(!out.ok && out.error).toMatch(/Lead page/);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a caller that is not the Lead', async () => {
    const { deps, send } = setup([row('lead'), row('other'), ws('w', 'other', asking(plain))], { callerId: 'other' });
    expect((await runAnswerAsk({ ref: 'w', answers: ['Postgres'] }, deps)).ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a workspace that is not under the Lead', async () => {
    const { deps, send } = setup([row('lead'), row('peer'), ws('w', 'peer', asking(plain))]);
    const out = await runAnswerAsk({ ref: 'w', answers: ['Postgres'] }, deps);
    expect(!out.ok && out.error).toMatch(/not a workspace under you/);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(Object.entries(OUTBOUND_DRAFT_ASKS))('refuses a %s draft and says the dial reserves it', async (_kind, ask) => {
    const draft: PlanQuestion[] = [
      { question: 'Merge PR #12 into main', header: ask.header, options: [{ label: ask.approve }, { label: ask.decline }] },
    ];
    const { deps, send } = setup([row('lead'), ws('w', 'lead', asking(draft))]);
    const out = await runAnswerAsk({ ref: 'w', answers: [ask.approve] }, deps);
    expect(!out.ok && out.error).toMatch(new RegExp(`${ask.label} draft.*autonomy dial`));
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a draft header even when its buttons were renamed', async () => {
    const odd: PlanQuestion[] = [{ question: 'Merge it?', header: 'Merge PR', options: [{ label: 'Yes' }, { label: 'No' }] }];
    const { deps } = setup([row('lead'), ws('w', 'lead', asking(odd))]);
    expect((await runAnswerAsk({ ref: 'w', answers: ['Yes'] }, deps)).ok).toBe(false);
  });

  it('refuses plan approval and other waits', async () => {
    const { deps, send } = setup([
      row('lead'),
      ws('plan', 'lead', asking(plain, 'plan')),
      ws('form', 'lead', asking(plain, 'decision')),
    ]);
    const plan = await runAnswerAsk({ ref: 'plan', answers: ['Postgres'] }, deps);
    expect(!plan.ok && plan.error).toMatch(/present_plan/);
    expect((await runAnswerAsk({ ref: 'form', answers: ['Postgres'] }, deps)).ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses when nothing is waiting or the answer count is wrong', async () => {
    const two: PlanQuestion[] = [...plain, { question: 'Region?', options: [{ label: 'us' }, { label: 'eu' }] }];
    const { deps, send } = setup([row('lead'), ws('idle', 'lead'), ws('w', 'lead', asking(two))]);
    expect((await runAnswerAsk({ ref: 'idle', answers: ['x'] }, deps)).ok).toBe(false);
    const short = await runAnswerAsk({ ref: 'w', answers: ['Postgres'] }, deps);
    expect(!short.ok && short.error).toMatch(/exactly 2/);
    expect(send).not.toHaveBeenCalled();
    expect((await runAnswerAsk({ ref: 'w', answers: ['Postgres', 'eu'] }, deps)).ok).toBe(true);
  });

  it('does not answer an ask the worker already got a reply to', async () => {
    const answered = asking(plain);
    answered.messages = [...answered.messages!, { role: 'user', text: 'SQLite', ts: '2026-12-14T11:00:00.000Z' }] as Thread['messages'];
    const { deps } = setup([row('lead'), ws('w', 'lead', answered)]);
    expect((await runAnswerAsk({ ref: 'w', answers: ['Postgres'] }, deps)).ok).toBe(false);
  });
});

describe('registerLeadAnswerAsk', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-answer-ask-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function registered(callerId: string): string[] {
    const names: string[] = [];
    const server = { tool: (name: string) => names.push(name) } as unknown as McpServer;
    const orch = { getThread: () => null, getThreads: () => [], send: async () => undefined };
    registerLeadAnswerAsk(server, orch, () => callerId);
    return names;
  }

  it("registers only on the Lead's chat, and only while the switch is on", () => {
    const lead = ensureLeadAgent(createGlobalChat);
    const other = createGlobalChat({ agent: 'claude', title: 'Other' });
    expect(registered(lead.id)).toEqual([]);
    saveLeadAnswersWorkerAsks(true);
    expect(registered(lead.id)).toEqual(['answer_ask']);
    expect(registered(other.id)).toEqual([]);
  });
});
