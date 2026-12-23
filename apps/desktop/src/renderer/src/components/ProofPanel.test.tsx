import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompletionCheck, EvidencePair } from '@sideboard-ai/core';
import { ProofPanel, completionCheckSummary, proofLabel } from './ProofPanel';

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

function check(over: Partial<CompletionCheck>): CompletionCheck {
  return {
    prUrl: 'https://github.com/o/r/pull/7',
    workerThreadId: 'w',
    status: 'met',
    misses: [],
    attempts: 1,
    sendBacks: 0,
    sendBackLimit: 2,
    checker: 'Codex',
    criteria: 'done-when',
    at: new Date(NOW - 3 * 60_000).toISOString(),
    ...over,
  };
}

describe('ProofPanel completion check', () => {
  it('shows the verdict above the captures, with no capture empty state', () => {
    const html = renderToStaticMarkup(
      createElement(ProofPanel, { threadId: 't1', now: NOW, pairs: [], check: check({}) }),
    );
    expect(html).toContain('proof-check is-ok');
    expect(html).toContain('Done-when met');
    expect(html).toContain('3m ago');
    expect(html).toContain('Checked by Codex · 1 check');
    expect(html).not.toContain('proof-empty');
    expect(html).toContain('No before and after captures');
    const after = renderToStaticMarkup(
      createElement(ProofPanel, { threadId: 't1', now: NOW, pairs: [], check: check({ attempts: 2, sendBacks: 1 }) }),
    );
    expect(after).toContain('Checked by Codex · 2 checks · 1 send-back');
  });

  it('lists each miss and what happens next', () => {
    const html = renderToStaticMarkup(
      createElement(ProofPanel, {
        threadId: 't1',
        now: NOW,
        pairs: [pair('tab', NOW - 1000, NOW)],
        check: check({ status: 'sent_back', sendBacks: 1, misses: ['No test covers the limit.'] }),
      }),
    );
    expect(html).toContain('Done-when not met');
    expect(html).toContain('Sent back to the worker (1 of 2)');
    expect(html).toContain('<li>No test covers the limit.</li>');
    expect(html.indexOf('proof-check')).toBeLessThan(html.indexOf('proof-pair'));
    expect(html).not.toContain('No before and after captures');
  });

  it('names each state', () => {
    expect(completionCheckSummary(check({ status: 'limit', sendBacks: 2 }))).toMatchObject({
      tone: 'err',
      note: 'Sent back 2 of 2. Left for you.',
    });
    expect(completionCheckSummary(check({ status: 'error', error: 'codex: not signed in' }))).toEqual({
      title: 'Completion check did not run',
      tone: 'err',
      note: 'codex: not signed in',
    });
    const failed = renderToStaticMarkup(
      createElement(ProofPanel, { threadId: 't1', now: NOW, pairs: [], check: check({ status: 'error', error: 'x' }) }),
    );
    expect(failed).not.toContain('Checked by');
    expect(completionCheckSummary(check({ status: 'checking', criteria: 'goal' })).title).toBe(
      'Checking the PR against its Goal',
    );
  });
});
