import { describe, expect, it, vi } from 'vitest';
import type { Thread } from '../types/thread.js';
import { MAX_ORCHESTRATOR_DEPTH } from '../orchestrator/org-tree.js';
import { createOrchestratorChat, orgTreeJson, type OrgToolDeps } from './org-tools.js';
import { buildOrgTree } from '../orchestrator/org-tree.js';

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
    ...over,
  } as Thread;
}

function deps(rows: Thread[], over: Partial<OrgToolDeps> = {}) {
  const store = [...rows];
  const createChat = vi.fn((opts: { title?: string; sourceRef: string; parentThreadId: string }) => {
    const created = row(`new-${store.length}`, {
      title: opts.title ?? 'Ajax',
      sourceRef: opts.sourceRef,
      parentThreadId: opts.parentThreadId,
    });
    store.push(created);
    return created;
  });
  const ensureChiefOrchestrator = vi.fn(() => {
    const hit = store.find((t) => t.chiefOrchestrator);
    if (hit) return hit;
    const chief = row('chief-lazy', { chiefOrchestrator: true, title: 'Chief Orchestrator' });
    store.push(chief);
    return chief;
  });
  const send = vi.fn(async () => undefined);
  const d: OrgToolDeps = {
    getThread: (id) => store.find((t) => t.id === id) ?? null,
    getThreads: () => store,
    createChat,
    ensureChiefOrchestrator,
    send,
    ...over,
  };
  return { d, createChat, ensureChiefOrchestrator, send, store };
}

describe('createOrchestratorChat', () => {
  it('binds the parent from env over a hallucinated argument', async () => {
    const { d, createChat } = deps([row('chief', { chiefOrchestrator: true }), row('reviews', { parentThreadId: 'chief' })], {
      envParentId: 'reviews',
    });
    const res = await createOrchestratorChat(d, { goal: 'Nits', title: 'Nits', parentChatId: 'made-up' });
    expect(res.ok).toBe(true);
    expect(createChat).toHaveBeenCalledWith({ title: 'Nits', sourceRef: 'Nits', parentThreadId: 'reviews' });
    const body = JSON.parse(res.text);
    expect(body).toMatchObject({ parentChatId: 'reviews', depth: 2, name: 'Nits orchestrator', parentCorrectedFrom: 'made-up' });
  });

  it('defaults to the Chief Orchestrator (created lazily) without env or argument', async () => {
    const { d, ensureChiefOrchestrator, createChat } = deps([]);
    const res = await createOrchestratorChat(d, { goal: 'Reviews' });
    expect(res.ok).toBe(true);
    expect(ensureChiefOrchestrator).toHaveBeenCalled();
    expect(createChat.mock.calls[0]![0].parentThreadId).toBe('chief-lazy');
    expect(JSON.parse(res.text).depth).toBe(1);
  });

  it('uses a valid argument parent when env is unset', async () => {
    const { d, createChat } = deps([row('chief', { chiefOrchestrator: true }), row('a', { parentThreadId: 'chief' })]);
    await createOrchestratorChat(d, { goal: 'x', parentChatId: 'a' });
    expect(createChat.mock.calls[0]![0].parentThreadId).toBe('a');
  });

  it('refuses a worktree chat as the parent', async () => {
    const { d, createChat } = deps(
      [row('chief', { chiefOrchestrator: true }), row('w', { sourceType: 'branch', repoPath: '/repo', parentThreadId: 'chief' })],
      { envParentId: 'w' },
    );
    const res = await createOrchestratorChat(d, { goal: 'x' });
    expect(res.ok).toBe(false);
    expect(createChat).not.toHaveBeenCalled();
  });

  it('enforces the depth cap', async () => {
    const rows = [row('chief', { chiefOrchestrator: true })];
    let parent = 'chief';
    for (let i = 1; i <= MAX_ORCHESTRATOR_DEPTH; i++) {
      rows.push(row(`d${i}`, { parentThreadId: parent }));
      parent = `d${i}`;
    }
    const { d, createChat } = deps(rows, { envParentId: parent });
    const res = await createOrchestratorChat(d, { goal: 'too deep' });
    expect(res.ok).toBe(false);
    expect(res.text).toMatch(/depth cap/);
    expect(createChat).not.toHaveBeenCalled();
  });

  it('sends the first prompt when given', async () => {
    const { d, send } = deps([row('chief', { chiefOrchestrator: true })], { envParentId: 'chief' });
    const res = await createOrchestratorChat(d, { goal: 'Reviews', prompt: 'Pick up eng-review PRs.' });
    expect(send).toHaveBeenCalledWith(expect.stringMatching(/^new-/), 'Pick up eng-review PRs.');
    expect(JSON.parse(res.text).started).toBe(true);
  });

  it('requires a goal', async () => {
    const { d } = deps([]);
    expect((await createOrchestratorChat(d, { goal: '  ' })).ok).toBe(false);
  });
});

describe('orgTreeJson', () => {
  it('reports the chain and workspace rollup compactly', () => {
    const roots = buildOrgTree([
      row('chief', { chiefOrchestrator: true, title: 'Chief Orchestrator' }),
      row('m', { parentThreadId: 'chief', title: 'Reviews' }),
      row('m2', { parentThreadId: 'm', quotaContinuedFromId: 'm', title: 'Reviews' }),
      row('w', { sourceType: 'pr', repoPath: '/repo', worktreePath: '/wt/w', parentThreadId: 'm', status: 'running' }),
    ]);
    const [chief] = orgTreeJson(roots);
    expect(chief!.name).toBe('Chief Orchestrator');
    const m = chief!.orchestrators[0]!;
    expect(m).toMatchObject({ id: 'm2', name: 'Reviews orchestrator', continuedChain: ['m', 'm2'], reportsTo: 'chief' });
    expect(m.workspaces?.[0]).toMatchObject({ id: 'w', urgency: 'running', link: 'sideboard://chat/w' });
    expect(orgTreeJson(roots, { includeWorkspaces: false })[0]!.orchestrators[0]!.workspaces).toBeUndefined();
  });
});
