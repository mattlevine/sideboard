import { describe, expect, it, vi } from 'vitest';
import type { Thread } from '../types/thread.js';
import { buildFleet } from '../orchestrator/fleet.js';
import { buildOrgTree, flattenOrgTree, MAX_ORCHESTRATOR_DEPTH } from '../orchestrator/org-tree.js';
import { chatAncestors } from './merge-gate-tool.js';
import {
  createOrchestratorChat,
  fleetJson,
  sendToChatOwnedBy,
  sendToChatOwnership,
  takeOverFromArchived,
  type OrgToolDeps,
} from './org-tools.js';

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
    // A parented orchestration fixture is a create_orchestrator sub-orchestrator (forks opt out with subOrchestrator: false).
    ...(over.parentThreadId && (over.sourceType ?? 'orchestration') === 'orchestration' ? { subOrchestrator: true } : {}),
    ...over,
  } as Thread;
}
const ws = (id: string, parent: string, over: Partial<Thread> = {}) =>
  row(id, { sourceType: 'pr', repoPath: '/repo', worktreePath: `/wt/${id}`, parentThreadId: parent, ...over });

describe('fleetJson (list_org)', () => {
  it('lists peers flat with chain, "you" and workspaces', () => {
    const fleet = buildFleet([
      row('m', { title: 'Reviews' }),
      row('m2', { parentThreadId: 'm', quotaContinuedFromId: 'm', title: 'Reviews' }),
      row('p', { title: 'Release' }),
      ws('w', 'm', { status: 'running' }),
    ]);
    const json = fleetJson(fleet, { callerId: 'm' });
    expect(json.map((o) => o.id)).toEqual(['m2', 'p']);
    expect(json[1]).toMatchObject({ name: 'Release orchestrator' });
    expect(json[1]!.you).toBeUndefined();
    expect(json[0]).toMatchObject({ id: 'm2', name: 'Reviews orchestrator', continuedChain: ['m', 'm2'], you: true });
    expect(json[0]!.workspaces?.[0]).toMatchObject({ id: 'w', urgency: 'running', link: 'sideboard://chat/w' });
    expect(json.some((o) => 'orchestrators' in o || 'reportsTo' in o || 'depth' in o)).toBe(false);
    expect(fleetJson(fleet, { includeWorkspaces: false })[0]!.workspaces).toBeUndefined();
  });

  it('adds reportsTo and depth for sub-orchestrators, listed after their parent', () => {
    const nodes = flattenOrgTree(
      buildOrgTree([
        row('m', { title: 'Release' }),
        row('p', { title: 'Docs' }),
        row('sub', { title: 'Notes', parentThreadId: 'm' }),
        ws('w', 'sub', { status: 'running' }),
      ]),
    );
    const json = fleetJson(nodes, { callerId: 'sub' });
    expect(json.map((o) => o.id)).toEqual(['m', 'sub', 'p']);
    expect(json[0]).not.toHaveProperty('reportsTo');
    expect(json[0]!.rollup).toMatchObject({ workspaces: 1, orchestrators: 1, urgency: 'running' });
    expect(json[1]).toMatchObject({ reportsTo: 'm', depth: 1, you: true, name: 'Notes orchestrator' });
  });
});

describe('takeOverFromArchived (send_to_chat)', () => {
  /** Apply the parent writes to the rows, as updateThread does on disk. */
  const takeOver = (threads: Thread[], caller: string, target: string) => {
    const moved: string[] = [];
    const from = takeOverFromArchived(threads, caller, target, (id, patch) => {
      moved.push(id);
      Object.assign(threads.find((t) => t.id === id)!, patch);
    });
    return { from, moved };
  };

  it('a live orchestrator that sends to an archived run’s checkout becomes its owner, with that checkout’s other chats', () => {
    const threads = [
      row('old', { title: 'Self-improvement', status: 'archived' }),
      row('lead', { title: 'Self-improvement' }),
      ws('w570', 'old'),
      ws('w570-tab', 'old', { worktreePath: '/wt/w570' }),
      ws('w568', 'old'),
    ];
    const { from, moved } = takeOver(threads, 'lead', 'w570');
    expect(from).toEqual({ id: 'old', title: 'Self-improvement orchestrator' });
    expect(moved).toEqual(['w570', 'w570-tab']);
    // The merge gate's ancestors now reach the orchestrator that took it over; the untouched checkout stays.
    const find = (id: string) => threads.find((t) => t.id === id) ?? null;
    expect(chatAncestors(find('w570')!, find)).toContain('lead');
    expect(chatAncestors(find('w568')!, find)).not.toContain('lead');
    expect(sendToChatOwnership(threads, 'lead', false, 'w570')).toEqual({});
  });

  it('leaves a live owner’s workspace, an unowned one, and a caller that is no orchestrator alone', () => {
    const threads = [row('a', { title: 'Phone sync' }), row('b'), ws('wa', 'a'), ws('loose', ''), row('old', { status: 'archived' }), ws('wo', 'old')];
    expect(takeOver(threads, 'b', 'wa')).toEqual({ from: null, moved: [] });
    expect(takeOver(threads, 'b', 'loose')).toEqual({ from: null, moved: [] });
    expect(takeOver(threads, 'wa', 'wo')).toEqual({ from: null, moved: [] });
    expect(takeOver(threads, undefined as unknown as string, 'wo')).toEqual({ from: null, moved: [] });
    expect(sendToChatOwnedBy(threads, 'b', 'wa')).toMatchObject({ id: 'a' });
  });

  it('an archived run with a live quota continuation is still owned by that continuation', () => {
    const threads = [
      row('m', { status: 'archived', quotaContinuationIds: ['m2'] }),
      row('m2', { parentThreadId: 'm', quotaContinuedFromId: 'm' }),
      row('other'),
      ws('w', 'm'),
    ];
    expect(takeOver(threads, 'other', 'w')).toEqual({ from: null, moved: [] });
  });
});

describe('sendToChatOwnedBy', () => {
  const threads = [
    row('a', { title: 'Phone sync' }),
    row('a2', { title: 'Phone sync', parentThreadId: 'a', quotaContinuedFromId: 'a' }),
    row('b', { title: 'Release' }),
    ws('wa', 'a'),
    ws('wa-fork', 'wa', { worktreePath: '/wt/wa' }),
    ws('wb', 'b'),
    ws('orphan', 'nobody'),
  ];

  it('names the owner when the target is another orchestrator\'s workspace', () => {
    expect(sendToChatOwnedBy(threads, 'b', 'wa')).toEqual({ id: 'a2', title: 'Phone sync orchestrator' });
    expect(sendToChatOwnedBy(threads, 'b', 'wa-fork')).toEqual({ id: 'a2', title: 'Phone sync orchestrator' });
  });

  it('names a peer orchestrator when the target is that orchestrator', () => {
    expect(sendToChatOwnedBy(threads, 'b', 'a2')).toEqual({ id: 'a2', title: 'Phone sync orchestrator' });
  });

  it('is null for the caller\'s own workspace, across its quota chain', () => {
    expect(sendToChatOwnedBy(threads, 'b', 'wb')).toBeNull();
    expect(sendToChatOwnedBy(threads, 'a2', 'wa')).toBeNull();
    expect(sendToChatOwnedBy(threads, 'a', 'wa-fork')).toBeNull();
  });

  it('is null for the caller\'s own sub-orchestrator and its workspaces', () => {
    const tree = [...threads, row('sub', { title: 'Notes', parentThreadId: 'b' }), ws('ws-sub', 'sub')];
    expect(sendToChatOwnedBy(tree, 'b', 'sub')).toBeNull();
    expect(sendToChatOwnedBy(tree, 'b', 'ws-sub')).toBeNull();
    // The sub-orchestrator does not own its parent's work.
    expect(sendToChatOwnedBy(tree, 'sub', 'wb')).toEqual({ id: 'b', title: 'Release orchestrator' });
  });

  it('is null with no caller or no owner', () => {
    expect(sendToChatOwnedBy(threads, undefined, 'wa')).toBeNull();
    expect(sendToChatOwnedBy(threads, 'b', 'orphan')).toBeNull();
  });
});

function deps(rows: Thread[], over: Partial<OrgToolDeps> = {}) {
  const store = [...rows];
  const createChat = vi.fn((opts: { title?: string; sourceRef: string; parentThreadId: string; subOrchestrator: true }) => {
    const created = row(`new-${store.length}`, {
      title: opts.title ?? 'Ajax',
      sourceRef: opts.sourceRef,
      parentThreadId: opts.parentThreadId,
      subOrchestrator: opts.subOrchestrator,
    });
    store.push(created);
    return created;
  });
  const send = vi.fn(async () => undefined);
  const d: OrgToolDeps = {
    getThread: (id) => store.find((t) => t.id === id) ?? null,
    getThreads: () => store,
    createChat,
    send,
    ...over,
  };
  return { d, createChat, send, store };
}

describe('createOrchestratorChat', () => {
  it('binds the parent from env over a hallucinated argument', async () => {
    const { d, createChat } = deps([row('top'), row('reviews', { parentThreadId: 'top' })], {
      callerId: 'reviews',
    });
    const res = await createOrchestratorChat(d, { goal: 'Nits', title: 'Nits', parentChatId: 'made-up' });
    expect(res.ok).toBe(true);
    expect(createChat).toHaveBeenCalledWith({ title: 'Nits', sourceRef: 'Nits', parentThreadId: 'reviews', subOrchestrator: true });
    const body = JSON.parse(res.text);
    expect(body).toMatchObject({ parentChatId: 'reviews', depth: 2, name: 'Nits orchestrator', parentCorrectedFrom: 'made-up' });
  });

  it('refuses without a calling orchestrator (no env, no argument)', async () => {
    const { d, createChat } = deps([row('top')]);
    const res = await createOrchestratorChat(d, { goal: 'Reviews' });
    expect(res.ok).toBe(false);
    expect(res.text).toMatch(/no calling orchestrator/);
    expect(createChat).not.toHaveBeenCalled();
  });

  it('a top-level orchestrator creates a sub-orchestrator at depth 1', async () => {
    const { d, createChat } = deps([row('top')], { callerId: 'top' });
    const res = await createOrchestratorChat(d, { goal: 'Reviews' });
    expect(res.ok).toBe(true);
    expect(createChat.mock.calls[0]![0].parentThreadId).toBe('top');
    expect(JSON.parse(res.text)).toMatchObject({ depth: 1, reportsTo: 'top orchestrator' });
  });

  it('uses a valid argument parent when env is unset', async () => {
    const { d, createChat } = deps([row('top'), row('a', { parentThreadId: 'top' })]);
    await createOrchestratorChat(d, { goal: 'x', parentChatId: 'a' });
    expect(createChat.mock.calls[0]![0].parentThreadId).toBe('a');
  });

  it('refuses a worktree chat as the parent', async () => {
    const { d, createChat } = deps(
      [row('top'), row('w', { sourceType: 'branch', repoPath: '/repo', parentThreadId: 'top' })],
      { callerId: 'w' },
    );
    const res = await createOrchestratorChat(d, { goal: 'x' });
    expect(res.ok).toBe(false);
    expect(createChat).not.toHaveBeenCalled();
  });

  it('enforces the depth cap', async () => {
    const rows = [row('top')];
    let parent = 'top';
    for (let i = 1; i <= MAX_ORCHESTRATOR_DEPTH; i++) {
      rows.push(row(`d${i}`, { parentThreadId: parent }));
      parent = `d${i}`;
    }
    const { d, createChat } = deps(rows, { callerId: parent });
    const res = await createOrchestratorChat(d, { goal: 'too deep' });
    expect(res.ok).toBe(false);
    expect(res.text).toMatch(/depth cap/);
    expect(createChat).not.toHaveBeenCalled();
  });

  it('sends the first prompt when given', async () => {
    const { d, send } = deps([row('top')], { callerId: 'top' });
    const res = await createOrchestratorChat(d, { goal: 'Reviews', prompt: 'Pick up eng-review PRs.' });
    expect(send).toHaveBeenCalledWith(expect.stringMatching(/^new-/), 'Pick up eng-review PRs.');
    expect(JSON.parse(res.text).started).toBe(true);
  });

  it('requires a goal', async () => {
    const { d } = deps([]);
    expect((await createOrchestratorChat(d, { goal: '  ' })).ok).toBe(false);
  });
});
