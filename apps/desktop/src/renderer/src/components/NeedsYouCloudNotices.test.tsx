// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { MacCloudStatus } from '@sideboard-ai/core';
import { NeedsYouCloudNotices } from './NeedsYouCloudNotices';
import { needsYouSettledEmpty, reloadDismissedNotices } from '../lib/cloud-status';

// The host's budget notices show in Needs you until dismissed on this Mac, even in an otherwise
// empty inbox (second and third reviews of #626).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  window.localStorage.clear();
  reloadDismissedNotices();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const reached = { askId: 'spend-100-1764547200000', title: 'Monthly spend budget reached' };
const archive = { askId: 'archive-w1', title: 'Waiting for a device to keep a copy' };
const status = (notices: { askId: string; title: string }[]) => ({ view: { kind: 'none' }, asks: [], notices }) as unknown as MacCloudStatus;
const emptyInbox = (cloud: MacCloudStatus, dismissedNotices: readonly string[] = []) =>
  needsYouSettledEmpty({ reviewsReady: true, reviewsError: null, rows: 0, reviews: 0, connectorPending: 0, mcpSignIns: 0, cloud, cloudRows: [], dismissedNotices });

describe('Needs you → notices from your cloud', () => {
  it('a budget-reached notice keeps an otherwise empty inbox from reading "Nothing needs you" until dismissed', () => {
    expect(emptyInbox(status([reached]))).toBe(false);
    expect(emptyInbox(status([reached]), [reached.askId])).toBe(true);
    expect(emptyInbox(status([]))).toBe(true);
  });

  it('shows the notice with the limits hint only for budget and cap notices, and Dismiss hides it on this Mac', () => {
    act(() => root.render(createElement(NeedsYouCloudNotices, { notices: [reached, archive] })));
    const rows = [...container.querySelectorAll('.connector-request')].map((r) => r.textContent ?? '');
    expect(rows[0]).toContain('Monthly spend budget reached');
    expect(rows[0]).toContain('stack.toml');
    expect(rows[1]).toContain('Waiting for a device to keep a copy');
    expect(rows[1]).not.toContain('stack.toml');
    act(() => container.querySelector('button')!.click());
    expect(container.textContent).not.toContain('Monthly spend budget reached');
    expect(JSON.parse(window.localStorage.getItem('sideboard.cloud.dismissedNotices')!)).toEqual([reached.askId]);
  });

  it('shows a notice again once it is raised again after Dismiss', () => {
    const show = (raised: string) => act(() => root.render(createElement(NeedsYouCloudNotices, { notices: [{ ...archive, raised }] })));
    show('first');
    act(() => container.querySelector('button')!.click());
    expect(container.textContent).not.toContain('Waiting for a device to keep a copy');
    show('first');
    expect(container.textContent).not.toContain('Waiting for a device to keep a copy');
    show('second');
    expect(container.textContent).toContain('Waiting for a device to keep a copy');
  });
});
