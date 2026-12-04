import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Thread } from '@sideboard-ai/core';
import { buildOrgTree, findOrgNode } from '../lib/org-chart';
import { OrgChart } from './OrgChart';
import { setTopChatLabel } from '@sideboard/org-tree';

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
    ...over,
  } as Thread;
}

const threads = [
  row('cos', { chiefOfStaff: true, title: 'Chief of Staff' }),
  row('reviews', { parentThreadId: 'cos', title: 'Reviews' }),
  row('nits', { parentThreadId: 'reviews', title: 'Nits' }),
  row('release', { parentThreadId: 'cos', title: 'Release' }),
  row('release2', { parentThreadId: 'release', quotaContinuedFromId: 'release', title: 'Release' }),
  row('w', { sourceType: 'pr', repoPath: '/r', worktreePath: '/wt/w', parentThreadId: 'nits', status: 'error', lastError: 'boom' }),
];

function render(id: string): string {
  const roots = buildOrgTree(threads);
  const node = findOrgNode(roots, id);
  const reportsTo = node?.parentId ? findOrgNode(roots, node.parentId) : null;
  return renderToStaticMarkup(createElement(OrgChart, { node, reportsTo, onSelect: () => {} }));
}

describe('OrgChart', () => {
  it('Chief of Staff shows direct reports; deeper levels start collapsed', () => {
    const html = render('cos');
    expect(html).toContain('Org chart · 2 reports');
    expect(html).toContain('Reviews orchestrator');
    expect(html).toContain('Release orchestrator');
    expect(html).not.toContain('Nits orchestrator');
    expect(html).toContain('1 blocked');
    // Quota chain collapses: Release shows once.
    expect(html.match(/>Release orchestrator</g)?.length).toBe(1);
  });

  it('an orchestrator shows who it reports to', () => {
    const html = render('nits');
    expect(html).toContain('Reports to Reviews orchestrator');
  });

  it('a continuation tip reports to the chain parent, not its earlier self', () => {
    const html = render('release2');
    expect(html).toContain('Reports to Chief of Staff');
  });

  it('names the top chat with the current label', () => {
    setTopChatLabel('chief-orchestrator');
    try {
      expect(render('release2')).toContain('Reports to Chief Orchestrator');
    } finally {
      setTopChatLabel('chief-of-staff');
    }
  });
});
