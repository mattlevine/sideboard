import { describe, expect, it } from 'vitest';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Thread } from '@sideboard-ai/core';
import { buildOrgTree, findOrgNode } from '../lib/org-chart';
import { OrgChart, fleetEntryState } from './OrgChart';

let n = 0;
function row(id: string, over: Partial<Thread> = {}): Thread {
  n += 1;
  return {
    id,
    title: id,
    status: 'idle',
    sourceType: 'orchestration',
    sourceRef: `goal for ${id}`,
    repoPath: '__global__',
    worktreePath: '/g',
    parentThreadId: null,
    createdAt: `2026-12-01T00:00:${String(n).padStart(2, '0')}.000Z`,
    agent: 'claude',
    messages: [],
    queue: [],
    // A parented orchestration fixture is a create_orchestrator sub-orchestrator (forks opt out with subOrchestrator: false).
    ...(over.parentThreadId && (over.sourceType ?? 'orchestration') === 'orchestration' ? { subOrchestrator: true } : {}),
    ...over,
  } as Thread;
}

const threads = [
  row('top', { title: 'Platform' }),
  row('reviews', { parentThreadId: 'top', title: 'Reviews' }),
  row('nits', { parentThreadId: 'reviews', title: 'Nits' }),
  row('release', { parentThreadId: 'top', title: 'Release' }),
  row('release2', { parentThreadId: 'release', quotaContinuedFromId: 'release', title: 'Release' }),
  row('w', { sourceType: 'pr', repoPath: '/r', worktreePath: '/wt/w', parentThreadId: 'nits', status: 'error', lastError: 'boom' }),
];

function render(id: string, all: Thread[] = threads, stateOf?: ComponentProps<typeof OrgChart>['stateOf']): string {
  const roots = buildOrgTree(all);
  const node = findOrgNode(roots, id);
  const reportsTo = node?.parentId ? findOrgNode(roots, node.parentId) : null;
  return renderToStaticMarkup(createElement(OrgChart, { node, reportsTo, onSelect: () => {}, stateOf }));
}

describe('OrgChart', () => {
  it('sub-orchestrators start collapsed, with the section header still counting what needs you', () => {
    const html = render('top');
    expect(html).toContain('Sub-orchestrators · 2');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('Reports to');
    expect(html).not.toContain('Reviews orchestrator');
    expect(html).not.toContain('Release orchestrator');
    expect(html).not.toContain('Nits orchestrator');
    // The errored workspace two levels down still shows on the collapsed header.
    expect(html).toContain('1 needs you');
  });

  it('a collapsed header counts working chats below, not only the ones that need you', () => {
    const html = render('top', [...threads, row('busy', { sourceType: 'pr', repoPath: '/r', worktreePath: '/wt/busy', parentThreadId: 'release', status: 'running' })]);
    expect(html).toContain('1 needs you');
    expect(html).toContain('1 working');
    expect(html).not.toContain('Release orchestrator');
  });

  it('counts every chat in a workspace, not only its newest', () => {
    const two = [
      row('top', { title: 'Platform' }),
      row('sub', { parentThreadId: 'top', title: 'Sub' }),
      row('old', { sourceType: 'pr', repoPath: '/r', worktreePath: '/wt/two', parentThreadId: 'sub' }),
      row('new', { sourceType: 'pr', repoPath: '/r', worktreePath: '/wt/two', parentThreadId: 'sub' }),
    ];
    // The older chat waits on a plan approval; the newest chat is idle.
    const stateOf: ComponentProps<typeof OrgChart>['stateOf'] = (entry) =>
      entry.id === 'old'
        ? { attention: 'needs_input', cause: 'plan', reason: 'Approve the plan' }
        : fleetEntryState(entry);
    expect(render('top', two, stateOf)).toContain('1 needs you');
    expect(render('top', two)).not.toContain('needs you');
  });

  it('the Agents-style default holds for nested levels: no rows until opened', () => {
    const html = render('reviews');
    expect(html).toContain('Reports to Platform orchestrator');
    expect(html).toContain('Sub-orchestrators · 1');
    expect(html).not.toContain('Nits orchestrator');
    expect(html).toContain('1 needs you');
  });

  it('an orchestrator shows who it reports to', () => {
    const html = render('nits');
    expect(html).toContain('Reports to Reviews orchestrator');
  });

  it('a continuation tip reports to the chain parent, not its earlier self', () => {
    const html = render('release2');
    expect(html).toContain('Reports to Platform orchestrator');
  });

});
