import { describe, expect, it } from 'vitest';
import { GLOBAL_WORKSPACE_ID } from '../store/orchestrator-thread.js';
import type { AncestorNode } from './orchestrator-ancestor.js';
import {
  connectedOrchestrator,
  liveContinuationTip,
  MAX_ORCHESTRATOR_ANCESTOR_HOPS,
  resolveOrchestratorAncestor,
} from './orchestrator-ancestor.js';

function node(partial: Partial<AncestorNode> & Pick<AncestorNode, 'id'>): AncestorNode {
  return {
    title: partial.id,
    parentThreadId: null,
    sourceType: 'branch',
    repoPath: '/repos/sideboard',
    status: 'idle',
    createdAt: '2026-12-01T00:00:00.000Z',
    ...partial,
  };
}

function orch(partial: Partial<AncestorNode> & Pick<AncestorNode, 'id'>): AncestorNode {
  return node({ sourceType: 'orchestration', repoPath: GLOBAL_WORKSPACE_ID, ...partial });
}

function finder(nodes: AncestorNode[]) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return (id: string) => byId.get(id) ?? null;
}

/** Leaf whose orchestrator is `depth` parent links up. */
function chain(depth: number): { find: ReturnType<typeof finder>; leaf: AncestorNode } {
  const nodes = [orch({ id: 'o' })];
  for (let i = 0; i < depth; i++) {
    nodes.push(node({ id: `n${i}`, parentThreadId: i === 0 ? 'o' : `n${i - 1}` }));
  }
  return { find: finder(nodes), leaf: nodes[nodes.length - 1]! };
}

describe('resolveOrchestratorAncestor', () => {
  it('sends a Review chat to the orchestrator that requested it, falling back when it is archived', () => {
    const nodes = [orch({ id: 'owner' }), orch({ id: 'lead' }), orch({ id: 'gone', status: 'archived' })];
    const review = (by: string) => node({ id: 'r', parentThreadId: 'owner', reviewRequestedBy: by });
    expect(resolveOrchestratorAncestor(review('lead'), finder(nodes))).toMatchObject({ ok: true, orchestrator: { id: 'lead' }, via: null });
    expect(resolveOrchestratorAncestor(review('gone'), finder(nodes))).toMatchObject({ ok: true, orchestrator: { id: 'owner' } });
    const loose = node({ id: 'r2', parentThreadId: null, reviewRequestedBy: 'lead' });
    expect(resolveOrchestratorAncestor(loose, finder(nodes))).toMatchObject({ ok: true, orchestrator: { id: 'lead' } });
  });

  it('returns a direct orchestration parent with no via', () => {
    const find = finder([orch({ id: 'o' })]);
    const r = resolveOrchestratorAncestor(node({ id: 'c', parentThreadId: 'o' }), find);
    expect(r).toMatchObject({ ok: true, orchestrator: { id: 'o' }, via: null });
  });

  it('reports the direct parent as via for a grandchild', () => {
    const find = finder([orch({ id: 'o' }), node({ id: 'p', parentThreadId: 'o' })]);
    const r = resolveOrchestratorAncestor(node({ id: 'c', parentThreadId: 'p' }), find);
    expect(r).toMatchObject({ ok: true, orchestrator: { id: 'o' }, via: { id: 'p' } });
  });

  it('prefers the newest live continuation from the forward links', () => {
    const find = finder([
      orch({ id: 'o', quotaContinuationIds: ['old', 'new', 'gone'] }),
      orch({ id: 'old', parentThreadId: 'o', createdAt: '2026-12-02T00:00:00.000Z' }),
      orch({ id: 'new', parentThreadId: 'o', createdAt: '2026-12-03T00:00:00.000Z' }),
    ]);
    const r = resolveOrchestratorAncestor(node({ id: 'c', parentThreadId: 'o' }), find);
    expect(r).toMatchObject({ ok: true, orchestrator: { id: 'new' } });
  });

  it('wakes a live continuation even when the original orchestrator is archived', () => {
    const find = finder([
      orch({ id: 'o', status: 'archived', quotaContinuationIds: ['next'] }),
      orch({ id: 'next', parentThreadId: 'o' }),
    ]);
    const r = resolveOrchestratorAncestor(node({ id: 'c', parentThreadId: 'o' }), find);
    expect(r).toMatchObject({ ok: true, orchestrator: { id: 'next' } });
  });

  it('follows the chain through an archived middle continuation to the live tip', () => {
    const find = finder([
      orch({ id: 'o', status: 'archived', quotaContinuationIds: ['mid'] }),
      orch({ id: 'mid', parentThreadId: 'o', status: 'archived', quotaContinuationIds: ['tip'] }),
      orch({ id: 'tip', parentThreadId: 'mid', createdAt: '2026-12-03T00:00:00.000Z' }),
    ]);
    const r = resolveOrchestratorAncestor(node({ id: 'c', parentThreadId: 'o' }), find);
    expect(r).toMatchObject({ ok: true, orchestrator: { id: 'tip' } });
  });

  it('names an archived orchestrator without waking it', () => {
    const find = finder([orch({ id: 'o', status: 'archived' })]);
    const r = resolveOrchestratorAncestor(node({ id: 'c', parentThreadId: 'o' }), find);
    expect(r).toMatchObject({ ok: false, reason: 'archived', orchestrator: { id: 'o' } });
  });

  it('skips missing parents, loops, and the continuation itself', () => {
    const find = finder([
      orch({ id: 'o', quotaContinuationIds: ['next'] }),
      orch({ id: 'next', parentThreadId: 'o' }),
    ]);
    expect(resolveOrchestratorAncestor(node({ id: 'c' }), find)).toEqual({
      ok: false,
      reason: 'no-parent',
    });
    expect(resolveOrchestratorAncestor(node({ id: 'c', parentThreadId: 'gone' }), find)).toEqual({
      ok: false,
      reason: 'not-found',
    });
    expect(resolveOrchestratorAncestor(node({ id: 'c', parentThreadId: 'c' }), find)).toEqual({
      ok: false,
      reason: 'cycle',
    });
    expect(resolveOrchestratorAncestor(find('next')!, find)).toEqual({ ok: false, reason: 'self' });
  });

  it('a continued sub-orchestrator climbs past its own quota chain to the orchestrator above it', () => {
    const find = finder([
      orch({ id: 'boss' }),
      orch({ id: 's', parentThreadId: 'boss', subOrchestrator: true, status: 'archived', quotaContinuationIds: ['s2'] }),
      orch({ id: 's2', parentThreadId: 's', status: 'archived', quotaContinuationIds: ['s3'] }),
      orch({ id: 's3', parentThreadId: 's2' }),
    ]);
    expect(resolveOrchestratorAncestor(find('s3')!, find)).toEqual({ ok: true, orchestrator: find('boss'), via: null });
    expect(resolveOrchestratorAncestor(find('s')!, find)).toMatchObject({ ok: true, orchestrator: { id: 'boss' } });
  });

  it('a fork of an orchestrator (parent link, no subOrchestrator) wakes no one, even after a quota failover', () => {
    const find = finder([
      orch({ id: 'boss' }),
      orch({ id: 'fork', parentThreadId: 'boss', quotaContinuationIds: ['fork2'] }),
      orch({ id: 'fork2', parentThreadId: 'fork' }),
      orch({ id: 'sub', parentThreadId: 'boss', subOrchestrator: true }),
      node({ id: 'ws', parentThreadId: 'fork2' }),
    ]);
    expect(resolveOrchestratorAncestor(find('fork')!, find)).toEqual({ ok: false, reason: 'no-parent' });
    expect(resolveOrchestratorAncestor(find('fork2')!, find)).toEqual({ ok: false, reason: 'self' });
    expect(resolveOrchestratorAncestor(find('sub')!, find)).toMatchObject({ ok: true, orchestrator: { id: 'boss' } });
    // A workspace still reports to whichever orchestrator created it.
    expect(resolveOrchestratorAncestor(find('ws')!, find)).toMatchObject({ ok: true, orchestrator: { id: 'fork2' } });
  });

  it('a continued sub-orchestrator whose head lost its parent reports self', () => {
    const find = finder([
      orch({ id: 's', parentThreadId: 'gone', subOrchestrator: true, quotaContinuationIds: ['s2'] }),
      orch({ id: 's2', parentThreadId: 's' }),
    ]);
    expect(resolveOrchestratorAncestor(find('s2')!, find)).toEqual({ ok: false, reason: 'self' });
  });

  it('reaches an orchestrator exactly at the hop cap and reports deeper chains as too deep', () => {
    const atCap = chain(MAX_ORCHESTRATOR_ANCESTOR_HOPS);
    expect(resolveOrchestratorAncestor(atCap.leaf, atCap.find).ok).toBe(true);
    const deep = chain(MAX_ORCHESTRATOR_ANCESTOR_HOPS + 1);
    expect(resolveOrchestratorAncestor(deep.leaf, deep.find)).toEqual({
      ok: false,
      reason: 'too-deep',
    });
  });
});

describe('connectedOrchestrator', () => {
  const fleet = orch({ id: 'orch', title: 'Fleet' });
  const agent = node({ id: 'agent', parentThreadId: 'orch', title: 'Implement' });
  const sibling = node({ id: 'sibling', parentThreadId: 'agent', title: 'Review' });
  const lone = node({ id: 'lone', title: 'Local' });
  const find = finder([fleet, agent, sibling, lone]);

  it('walks a forked agent back to the orchestrator', () => {
    expect(connectedOrchestrator(agent, find)?.id).toBe('orch');
    expect(connectedOrchestrator(sibling, find)?.title).toBe('Fleet');
  });

  it('is empty for a lone chat and for the orchestrator itself', () => {
    expect(connectedOrchestrator(lone, find)).toBeNull();
    expect(connectedOrchestrator(fleet, find)).toBeNull();
  });

  it('reaches a 10-deep chain', () => {
    const { find: deepFind, leaf } = chain(10);
    expect(connectedOrchestrator(leaf, deepFind)?.id).toBe('o');
  });
});

describe('liveContinuationTip', () => {
  it('picks the last link when continuations share a millisecond', () => {
    // node() gives every chat the same createdAt, as a fast failover chain can.
    const a = orch({ id: 'a', quotaContinuationIds: ['b'] });
    const b = orch({ id: 'b', quotaContinuationIds: ['c'] });
    const c = orch({ id: 'c' });
    expect(liveContinuationTip(a, finder([a, b, c]))?.id).toBe('c');
  });
});
