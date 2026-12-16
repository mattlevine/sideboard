// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NeedsYouCloudNotices } from './NeedsYouCloudNotices';

// The host's budget notice (80% or reached) shows in Needs you until dismissed on this Mac (review of #626, 5).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const notices = [{ askId: 'spend-80-1', title: 'Cloud workspaces spent $24.10 of $30.00 this month' }];

describe('Needs you → notices from your cloud', () => {
  it('shows the budget warning, and Dismiss hides it on this Mac for good', () => {
    act(() => root.render(createElement(NeedsYouCloudNotices, { notices })));
    expect(container.textContent).toContain('Cloud workspaces spent $24.10 of $30.00 this month');
    act(() => container.querySelector('button')!.click());
    expect(container.textContent).toBe('');
    act(() => root.render(createElement(NeedsYouCloudNotices, { notices: [...notices] })));
    expect(container.textContent).toBe('');
    expect(JSON.parse(window.localStorage.getItem('sideboard.cloud.dismissedNotices')!)).toEqual(['spend-80-1']);
  });

  it('shows nothing without notices', () => {
    act(() => root.render(createElement(NeedsYouCloudNotices, { notices: [] })));
    expect(container.textContent).toBe('');
  });
});
