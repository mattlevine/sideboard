import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { EvidencePair } from '@sideboard-ai/core';
import { ProofPanel, proofLabel } from './ProofPanel';

const NOW = Date.parse('2026-12-11T18:00:00.000Z');

function pair(label: string, beforeAt: number | null, afterAt: number | null): EvidencePair {
  const shot = (at: number, side: 'before' | 'after') => ({
    at,
    label,
    side,
    path: `.context/evidence/${at}-${label}-${side}.png`,
  });
  return {
    label,
    before: beforeAt === null ? null : shot(beforeAt, 'before'),
    after: afterAt === null ? null : shot(afterAt, 'after'),
    at: Math.max(beforeAt ?? 0, afterAt ?? 0),
  };
}

describe('ProofPanel', () => {
  it('humanizes the label', () => {
    expect(proofLabel('review-tab')).toBe('Review tab');
    expect(proofLabel('')).toBe('Window');
  });

  it('shows each pair side by side, before then after, newest first', () => {
    const html = renderToStaticMarkup(
      createElement(ProofPanel, {
        threadId: 't1',
        now: NOW,
        pairs: [
          pair('proof-tab', NOW - 5 * 60_000, NOW - 2 * 60_000),
          pair('sidebar', NOW - 3 * 3600_000, NOW - 3 * 3600_000 + 1000),
        ],
      }),
    );
    expect(html.match(/class="proof-pair"/g)).toHaveLength(2);
    expect(html.indexOf('Proof tab')).toBeLessThan(html.indexOf('Sidebar'));
    expect(html).toContain('2m ago');
    expect(html).toContain('2h ago');
    const grid = html.slice(html.indexOf('proof-pair-grid'));
    expect(grid.indexOf('>Before<')).toBeLessThan(grid.indexOf('>After<'));
    expect(html).not.toContain('Not captured yet');
    expect(html.match(/class="proof-pair-compare"/g)).toHaveLength(2);
    expect(html.match(/class="proof-shot-open"/g)).toHaveLength(4);
  });

  it('marks a missing side and has an empty state', () => {
    const half = renderToStaticMarkup(
      createElement(ProofPanel, { threadId: 't1', now: NOW, pairs: [pair('tab', NOW, null)] }),
    );
    expect(half).toContain('proof-shot is-missing');
    expect(half).toContain('Not captured yet');
    const empty = renderToStaticMarkup(
      createElement(ProofPanel, { threadId: 't1', now: NOW, pairs: [] }),
    );
    expect(empty).toContain('No before and after captures yet');
  });
});
