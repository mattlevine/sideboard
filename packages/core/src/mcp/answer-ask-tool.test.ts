import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Thread } from '../types/thread.js';
import type { AgentBlock } from '../types/agent-block.js';
import { PLAN_QUESTION_ANSWERS_PREFIX, parsePlanQuestionsInput, planQuestionsSignature, type PlanQuestion } from '../plan/ask-user.js';
import { readThread, writeThread } from '../store/thread-store.js';
import { updateDefaultsSettings } from '../store/app-settings.js';
import {
  claimAskedQuestion,
  directOwner,
  registerAnswerAskTool,
  releaseAskedQuestion,
  runAnswerAsk,
  type AnswerAskDeps,
} from './answer-ask-tool.js';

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
    agentBlock: {
      reason: questions[0]!.question,
      source,
      at: '2026-12-14T10:00:00.000Z',
      questionSignature: planQuestionsSignature(questions),
      questions,
    },
    messages: [{ role: 'user', text: 'go', ts: '2026-12-14T09:00:00.000Z' }] as Thread['messages'],
  };
}

/** Releases (top) runs a Nits sub-orchestrator; Billing is a peer top-level orchestrator. */
function fleet(extra: Thread[] = []): Thread[] {
  return [
    row('top', { title: 'Releases' }),
    row('sub', { title: 'Nits', parentThreadId: 'top' }),
    row('peer', { title: 'Billing' }),
    ...extra,
  ];
}

function setup(threads: Thread[], over: Partial<AnswerAskDeps> = {}) {
  const send = vi.fn(async () => undefined);
  const deps: AnswerAskDeps = {
    getThread: (id) => threads.find((t) => t.id === id),
    getThreads: () => threads,
    callerId: 'top',
    enabled: () => true,
    send,
    // The store claim, kept on the in-memory fixtures.
    claim: async (id, signature) => {
      const t = threads.find((x) => x.id === id)!;
      if (t.dismissedQuestionSignature === signature) return false;
      t.dismissedQuestionSignature = signature;
      return true;
    },
    ...over,
  };
  return { deps, send };
}

describe('directOwner', () => {
  it('is the orchestrator that created the chat, not its parent', () => {
    const threads = fleet([ws('w-top', 'top'), ws('w-sub', 'sub')]);
    expect(directOwner(threads, 'w-top')?.id).toBe('top');
    expect(directOwner(threads, 'w-sub')?.id).toBe('sub');
    expect(directOwner(threads, 'sub')).toBeNull();
  });
});

describe('runAnswerAsk', () => {
  it("answers its own worker's plain question, signed with the orchestrator's title", async () => {
    const { deps, send } = setup(fleet([ws('w', 'top', asking(plain))]));
    const out = await runAnswerAsk({ ref: 'w', answers: ['postgres'] }, deps);
    expect(out).toMatchObject({ ok: true, chatId: 'w', answered: 1 });
    const [id, text, opts] = send.mock.calls[0]! as unknown as [string, string, { attachments: [] }];
    expect(id).toBe('w');
    // Files the person staged in the worker's composer are not sent with the answer.
    expect(opts).toEqual({ attachments: [] });
    expect(text.startsWith(PLAN_QUESTION_ANSWERS_PREFIX)).toBe(true);
    expect(text).toContain('→ Postgres');
    expect(text).toContain('_Answered by Releases orchestrator, not the person.');
  });

  it("answers a sub-orchestrator's worker only from that sub-orchestrator", async () => {
    const threads = fleet([ws('w', 'sub', asking(plain))]);
    const parent = setup(threads);
    const viaParent = await runAnswerAsk({ ref: 'w', answers: ['Postgres'] }, parent.deps);
    expect(!viaParent.ok && viaParent.error).toMatch(/worker of Nits orchestrator, not yours/);
    expect(parent.send).not.toHaveBeenCalled();
    const sub = setup(threads, { callerId: 'sub' });
    expect((await runAnswerAsk({ ref: 'w', answers: ['Postgres'] }, sub.deps)).ok).toBe(true);
  });

  it("refuses another top-level orchestrator's worker and an unowned chat", async () => {
    const { deps, send } = setup(fleet([ws('w-peer', 'peer', asking(plain)), ws('w-none', null, asking(plain))]));
    expect((await runAnswerAsk({ ref: 'w-peer', answers: ['Postgres'] }, deps)).ok).toBe(false);
    const none = await runAnswerAsk({ ref: 'w-none', answers: ['Postgres'] }, deps);
    expect(!none.ok && none.error).toMatch(/not one of your workers/);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses while the Settings switch is off, and without a calling orchestrator', async () => {
    const off = setup(fleet([ws('w', 'top', asking(plain))]), { enabled: () => false });
    const out = await runAnswerAsk({ ref: 'w', answers: ['Postgres'] }, off.deps);
    expect(!out.ok && out.error).toMatch(/Settings → Agents/);
    const nobody = setup(fleet([ws('w', 'top', asking(plain))]), { callerId: undefined });
    expect((await runAnswerAsk({ ref: 'w', answers: ['Postgres'] }, nobody.deps)).ok).toBe(false);
    expect(off.send).not.toHaveBeenCalled();
    expect(nobody.send).not.toHaveBeenCalled();
  });

  it('refuses a question the worker marked for the person', async () => {
    const forPerson = parsePlanQuestionsInput({ forPerson: true, questions: plain });
    const { deps, send } = setup(fleet([ws('w', 'top', asking(forPerson))]));
    const out = await runAnswerAsk({ ref: 'w', answers: ['Postgres'] }, deps);
    expect(!out.ok && out.error).toMatch(/forPerson/);
    expect(send).not.toHaveBeenCalled();
  });

  it('answers a merge-shaped question like any other plain question (no dial drafts)', async () => {
    const merge: PlanQuestion[] = [
      { question: 'Merge PR #12 into main?', header: 'Merge PR', options: [{ label: 'Merge' }, { label: "Don't merge" }] },
    ];
    const { deps, send } = setup(fleet([ws('w', 'top', asking(merge))]));
    expect((await runAnswerAsk({ ref: 'w', answers: ["Don't merge"] }, deps)).ok).toBe(true);
    expect(send).toHaveBeenCalledOnce();
  });

  it('answers a waiting question once: a second call is refused as already answered', async () => {
    const { deps, send } = setup(fleet([ws('w', 'top', asking(plain))]));
    expect((await runAnswerAsk({ ref: 'w', answers: ['Postgres'] }, deps)).ok).toBe(true);
    const again = await runAnswerAsk({ ref: 'w', answers: ['SQLite'] }, deps);
    expect(!again.ok && again.error).toMatch(/already answered/);
    expect(send).toHaveBeenCalledOnce();
  });

  it('queues only one reply when two answers race', async () => {
    const { deps, send } = setup(fleet([ws('w', 'top', asking(plain))]));
    const results = await Promise.all([
      runAnswerAsk({ ref: 'w', answers: ['Postgres'] }, deps),
      runAnswerAsk({ ref: 'w', answers: ['SQLite'] }, deps),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(send).toHaveBeenCalledOnce();
  });

  it('releases the claim when the send fails, so the question can be answered again', async () => {
    const threads = fleet([ws('w', 'top', asking(plain))]);
    const release = vi.fn(async (id: string) => {
      threads.find((t) => t.id === id)!.dismissedQuestionSignature = null;
    });
    const failing = setup(threads, { send: vi.fn(async () => Promise.reject(new Error('archived'))), release });
    await expect(runAnswerAsk({ ref: 'w', answers: ['Postgres'] }, failing.deps)).rejects.toThrow('archived');
    expect(release).toHaveBeenCalledOnce();
    const retry = setup(threads);
    expect((await runAnswerAsk({ ref: 'w', answers: ['Postgres'] }, retry.deps)).ok).toBe(true);
  });

  it('refuses plan approval and other waits', async () => {
    const { deps, send } = setup(
      fleet([ws('plan', 'top', asking(plain, 'plan')), ws('form', 'top', asking(plain, 'decision'))]),
    );
    const plan = await runAnswerAsk({ ref: 'plan', answers: ['Postgres'] }, deps);
    expect(!plan.ok && plan.error).toMatch(/present_plan/);
    expect((await runAnswerAsk({ ref: 'form', answers: ['Postgres'] }, deps)).ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses when nothing is waiting or the answer count is wrong', async () => {
    const two: PlanQuestion[] = [...plain, { question: 'Region?', options: [{ label: 'us' }, { label: 'eu' }] }];
    const { deps, send } = setup(fleet([ws('idle', 'top'), ws('w', 'top', asking(two))]));
    expect((await runAnswerAsk({ ref: 'idle', answers: ['x'] }, deps)).ok).toBe(false);
    const short = await runAnswerAsk({ ref: 'w', answers: ['Postgres'] }, deps);
    expect(!short.ok && short.error).toMatch(/exactly 2/);
    expect(send).not.toHaveBeenCalled();
    expect((await runAnswerAsk({ ref: 'w', answers: ['Postgres', 'eu'] }, deps)).ok).toBe(true);
  });

  it('does not answer an ask the worker already got a reply to', async () => {
    const answered = asking(plain);
    answered.messages = [...answered.messages!, { role: 'user', text: 'SQLite', ts: '2026-12-14T11:00:00.000Z' }] as Thread['messages'];
    const { deps } = setup(fleet([ws('w', 'top', answered)]));
    expect((await runAnswerAsk({ ref: 'w', answers: ['Postgres'] }, deps)).ok).toBe(false);
  });
});

describe('registerAnswerAskTool', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-answer-ask-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function registered(): string[] {
    const names: string[] = [];
    const server = { tool: (name: string) => names.push(name) } as unknown as McpServer;
    registerAnswerAskTool(server, { getThread: () => null, getThreads: () => [], send: async () => undefined }, () => 'top');
    return names;
  }

  it('registers only while Settings → Agents lets orchestrators answer (off by default)', () => {
    expect(registered()).toEqual([]);
    updateDefaultsSettings({ orchestratorsAnswerAsks: true });
    expect(registered()).toEqual(['answer_ask']);
    updateDefaultsSettings({ orchestratorsAnswerAsks: false });
    expect(registered()).toEqual([]);
  });

  it("passes attachments: [] to the worker's send, so staged composer files stay with the person", async () => {
    updateDefaultsSettings({ orchestratorsAnswerAsks: true });
    const threads = fleet([ws('w', 'top', asking(plain))]);
    for (const t of threads) writeThread(t);
    let handler: ((args: { ref: string; answers: string[] }) => Promise<unknown>) | undefined;
    const server = {
      tool: (_name: string, _desc: string, _schema: unknown, fn: typeof handler) => {
        handler = fn;
      },
    } as unknown as McpServer;
    const send = vi.fn(async () => undefined);
    registerAnswerAskTool(
      server,
      { getThread: (id) => readThread(id), getThreads: () => threads.map((t) => readThread(t.id) ?? t), send },
      () => 'top',
    );
    await handler!({ ref: 'w', answers: ['Postgres'] });
    expect(send).toHaveBeenCalledOnce();
    expect((send.mock.calls[0] as unknown[])[2]).toEqual({ followUp: 'join', attachments: [] });
  });
});

describe('claimAskedQuestion', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-answer-claim-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('claims a question set once on the worker record, and release frees it', async () => {
    writeThread(ws('w', 'top', asking(plain)));
    const sig = planQuestionsSignature(plain);
    expect(await claimAskedQuestion('w', sig)).toBe(true);
    expect(readThread('w')?.dismissedQuestionSignature).toBe(sig);
    expect(await claimAskedQuestion('w', sig)).toBe(false);
    await releaseAskedQuestion('w', sig);
    expect(readThread('w')?.dismissedQuestionSignature).toBeNull();
    expect(await claimAskedQuestion('w', sig)).toBe(true);
  });
});
