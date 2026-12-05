import { describe, expect, it } from 'vitest';
import type { Thread } from '../types/thread.js';
import { buildFleet } from '../orchestrator/fleet.js';
import { fleetJson, sendToChatOwnedBy } from './org-tools.js';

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

  it('is null with no caller or no owner', () => {
    expect(sendToChatOwnedBy(threads, undefined, 'wa')).toBeNull();
    expect(sendToChatOwnedBy(threads, 'b', 'orphan')).toBeNull();
  });
});
