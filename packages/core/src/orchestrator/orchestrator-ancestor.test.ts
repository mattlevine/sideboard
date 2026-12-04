import { describe, expect, it } from 'vitest';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import type { AncestorNode } from './orchestrator-ancestor.js';
import {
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
    quotaContinuedFromId: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    ...partial,
  };
}

function orch(partial: Partial<AncestorNode> & Pick<AncestorNode, 'id'>): AncestorNode {
  return node({ sourceType: 'orchestration', repoPath: GLOBAL_WORKSPACE_ID, ...partial });
}

function store(nodes: AncestorNode[]) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return {
    find: (id: string) => byId.get(id) ?? null,
    continuationsOf: (id: string) => nodes.filter((n) => n.quotaContinuedFromId === id),
  };
}

describe('resolveOrchestratorAncestor', () => {
  it('returns a direct orchestration parent with no via', () => {
    const s = store([orch({ id: 'o' })]);
    const r = resolveOrchestratorAncestor(node({ id: 'c', parentThreadId: 'o' }), s.find, s);
    expect(r).toMatchObject({ ok: true, orchestrator: { id: 'o' }, via: null });
  });

  it('reports the direct parent as via for a grandchild', () => {
    const s = store([orch({ id: 'o' }), node({ id: 'p', parentThreadId: 'o' })]);
    const r = resolveOrchestratorAncestor(node({ id: 'c', parentThreadId: 'p' }), s.find, s);
    expect(r).toMatchObject({ ok: true, orchestrator: { id: 'o' }, via: { id: 'p' } });
  });

  it('prefers the newest live continuation', () => {
    const s = store([
      orch({ id: 'o' }),
      orch({ id: 'old', parentThreadId: 'o', quotaContinuedFromId: 'o', createdAt: '2026-12-02T00:00:00.000Z' }),
      orch({ id: 'new', parentThreadId: 'o', quotaContinuedFromId: 'o', createdAt: '2026-12-03T00:00:00.000Z' }),
    ]);
    const r = resolveOrchestratorAncestor(node({ id: 'c', parentThreadId: 'o' }), s.find, s);
    expect(r).toMatchObject({ ok: true, orchestrator: { id: 'new' } });
  });

  it('wakes a live continuation even when the original orchestrator is archived', () => {
    const s = store([
      orch({ id: 'o', status: 'archived' }),
      orch({ id: 'next', parentThreadId: 'o', quotaContinuedFromId: 'o' }),
    ]);
    const r = resolveOrchestratorAncestor(node({ id: 'c', parentThreadId: 'o' }), s.find, s);
    expect(r).toMatchObject({ ok: true, orchestrator: { id: 'next' } });
  });

  it('skips the child itself, missing parents, and over-deep chains', () => {
    const s = store([orch({ id: 'o' })]);
    expect(resolveOrchestratorAncestor(node({ id: 'o', parentThreadId: 'o' }), s.find, s)).toEqual({
      ok: false,
      reason: 'cycle',
    });
    expect(resolveOrchestratorAncestor(node({ id: 'c' }), s.find, s)).toEqual({
      ok: false,
      reason: 'no-parent',
    });
    expect(resolveOrchestratorAncestor(node({ id: 'c', parentThreadId: 'gone' }), s.find, s)).toEqual({
      ok: false,
      reason: 'not-found',
    });
    const chain = [orch({ id: 'o' })];
    for (let i = 0; i <= MAX_ORCHESTRATOR_ANCESTOR_HOPS; i++) {
      chain.push(node({ id: `n${i}`, parentThreadId: i === 0 ? 'o' : `n${i - 1}` }));
    }
    const deep = store(chain);
    const leaf = node({ id: 'leaf', parentThreadId: `n${MAX_ORCHESTRATOR_ANCESTOR_HOPS}` });
    expect(resolveOrchestratorAncestor(leaf, deep.find, deep).ok).toBe(false);
  });
});
