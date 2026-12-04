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
  const ensureChiefOfStaff = vi.fn(() => {
    const hit = store.find((t) => t.chiefOfStaff);
    if (hit) return hit;
    const cos = row('cos-lazy', { chiefOfStaff: true, title: 'Chief of Staff' });
    store.push(cos);
    return cos;
  });
  const send = vi.fn(async () => undefined);
  const d: OrgToolDeps = {
    getThread: (id) => store.find((t) => t.id === id) ?? null,
    getThreads: () => store,
    createChat,
    ensureChiefOfStaff,
    send,
    ...over,
  };
  return { d, createChat, ensureChiefOfStaff, send, store };
}

describe('createOrchestratorChat', () => {
  it('binds the parent from env over a hallucinated argument', async () => {
    const { d, createChat } = deps([row('cos', { chiefOfStaff: true }), row('reviews', { parentThreadId: 'cos' })], {
      envParentId: 'reviews',
    });
    const res = await createOrchestratorChat(d, { goal: 'Nits', title: 'Nits', parentChatId: 'made-up' });
    expect(res.ok).toBe(true);
    expect(createChat).toHaveBeenCalledWith({ title: 'Nits', sourceRef: 'Nits', parentThreadId: 'reviews' });
    const body = JSON.parse(res.text);
    expect(body).toMatchObject({ parentChatId: 'reviews', depth: 2, name: 'Nits orchestrator', parentCorrectedFrom: 'made-up' });
  });

  it('defaults to the Chief of Staff (created lazily) without env or argument', async () => {
    const { d, ensureChiefOfStaff, createChat } = deps([]);
    const res = await createOrchestratorChat(d, { goal: 'Reviews' });
    expect(res.ok).toBe(true);
    expect(ensureChiefOfStaff).toHaveBeenCalled();
    expect(createChat.mock.calls[0]![0].parentThreadId).toBe('cos-lazy');
    expect(JSON.parse(res.text).depth).toBe(1);
  });

  it('uses a valid argument parent when env is unset', async () => {
    const { d, createChat } = deps([row('cos', { chiefOfStaff: true }), row('a', { parentThreadId: 'cos' })]);
    await createOrchestratorChat(d, { goal: 'x', parentChatId: 'a' });
    expect(createChat.mock.calls[0]![0].parentThreadId).toBe('a');
  });

  it('refuses a worktree chat as the parent', async () => {
    const { d, createChat } = deps(
      [row('cos', { chiefOfStaff: true }), row('w', { sourceType: 'branch', repoPath: '/repo', parentThreadId: 'cos' })],
      { envParentId: 'w' },
    );
    const res = await createOrchestratorChat(d, { goal: 'x' });
    expect(res.ok).toBe(false);
    expect(createChat).not.toHaveBeenCalled();
  });

  it('enforces the depth cap', async () => {
    const rows = [row('cos', { chiefOfStaff: true })];
    let parent = 'cos';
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
    const { d, send } = deps([row('cos', { chiefOfStaff: true })], { envParentId: 'cos' });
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
      row('cos', { chiefOfStaff: true, title: 'Chief of Staff' }),
      row('m', { parentThreadId: 'cos', title: 'Reviews' }),
      row('m2', { parentThreadId: 'm', quotaContinuedFromId: 'm', title: 'Reviews' }),
      row('w', { sourceType: 'pr', repoPath: '/repo', worktreePath: '/wt/w', parentThreadId: 'm', status: 'running' }),
    ]);
    const [cos] = orgTreeJson(roots);
    expect(cos!.name).toBe('Chief of Staff');
    const m = cos!.orchestrators[0]!;
    expect(m).toMatchObject({ id: 'm2', name: 'Reviews orchestrator', continuedChain: ['m', 'm2'], reportsTo: 'cos' });
    expect(m.workspaces?.[0]).toMatchObject({ id: 'w', urgency: 'running', link: 'sideboard://chat/w' });
    expect(orgTreeJson(roots, { includeWorkspaces: false })[0]!.orchestrators[0]!.workspaces).toBeUndefined();
  });
});
