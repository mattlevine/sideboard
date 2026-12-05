import { describe, expect, it } from 'vitest';
import type { Thread } from '@sideboard-ai/core';
import { connectedOrchestrator } from '@sideboard/orchestrator-ancestor';
import { GLOBAL_WORKSPACE_ID } from './global-workspace';

type Row = Pick<
  Thread,
  'id' | 'title' | 'parentThreadId' | 'sourceType' | 'repoPath' | 'status' | 'createdAt'
> &
  Pick<Partial<Thread>, 'quotaContinuationIds'>;

function row(partial: Partial<Row> & Pick<Row, 'id'>): Row {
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

/** The "Back to main agent" bar resolves with core's walk (shared via alias). */
describe('connectedOrchestrator (renderer alias)', () => {
  it('names the live quota continuation, not the chat that hit its quota', () => {
    const rows = [
      row({
        id: 'orch',
        sourceType: 'orchestration',
        repoPath: GLOBAL_WORKSPACE_ID,
        quotaContinuationIds: ['cont'],
      }),
      row({ id: 'cont', sourceType: 'orchestration', repoPath: GLOBAL_WORKSPACE_ID, parentThreadId: 'orch' }),
      row({ id: 'agent', parentThreadId: 'orch' }),
      row({ id: 'review', parentThreadId: 'agent' }),
    ];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const find = (id: string) => byId.get(id) ?? null;
    expect(connectedOrchestrator(byId.get('review')!, find)?.id).toBe('cont');
    expect(connectedOrchestrator(byId.get('orch')!, find)).toBeNull();
  });

  it('reaches a 10-deep fork chain', () => {
    const rows = [row({ id: 'orch', sourceType: 'orchestration', repoPath: GLOBAL_WORKSPACE_ID })];
    for (let i = 0; i < 10; i++) {
      rows.push(row({ id: `n${i}`, parentThreadId: i === 0 ? 'orch' : `n${i - 1}` }));
    }
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(connectedOrchestrator(rows[rows.length - 1]!, (id) => byId.get(id) ?? null)?.id).toBe(
      'orch',
    );
  });
});
