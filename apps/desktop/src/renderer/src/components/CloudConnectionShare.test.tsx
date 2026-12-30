// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { MacCloudStatus } from '@sideboard-ai/core';
import { cloudHasRows } from '../lib/cloud-status';
import { secretRowView } from './CloudAccessSettings';
import { CloudConnectionApprovalList, CloudConnectionLine, CONNECTIONS_DOCS, NeedsYouCloudConnections } from './CloudConnectionShare';
import { CloudMirror, CONNECTIONS_NOT_COPIED, MIRROR_NOTICE } from './CloudMirror';

// Connected tokens are shared with the cloud unless marked This Mac only (self-hosted-cloud.md §28).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const status = (connections: MacCloudStatus['connections'], view = 'none'): MacCloudStatus => ({ view: { kind: view }, connections }) as unknown as MacCloudStatus;

let container: HTMLElement;
let root: Root;
const calls = {
  setCloudConnectionMacOnly: vi.fn(async () => undefined),
  shareCloudConnection: vi.fn(async () => undefined),
  ackCloudConnectionsNotice: vi.fn(async () => undefined),
  openExternal: vi.fn(async () => undefined),
};
beforeEach(() => {
  for (const call of Object.values(calls)) call.mockClear();
  (window as unknown as { sideboard: unknown }).sideboard = calls;
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = (node: ReturnType<typeof createElement>) => act(() => root.render(node));
const click = (selector: string) => act(() => container.querySelector<HTMLElement>(selector)?.click());

describe('CloudConnectionLine', () => {
  it('says a connection is shared, and marks it This Mac only', () => {
    render(createElement(CloudConnectionLine, { service: 'vercel', share: { state: 'shared' } }));
    expect(container.textContent).toContain('Shared with your cloud');
    click('input');
    expect(calls.setCloudConnectionMacOnly).toHaveBeenCalledWith('vercel', true);
  });

  it('unmarks one, and offers Share for one the person removed', () => {
    render(createElement(CloudConnectionLine, { service: 'supabase', share: { state: 'mac-only' } }));
    expect(container.textContent).toBe('This Mac only'); // the checkbox's label, not said twice
    click('input');
    expect(calls.setCloudConnectionMacOnly).toHaveBeenCalledWith('supabase', false);
    render(createElement(CloudConnectionLine, { service: 'supabase', share: { state: 'not-shared', reason: 'You removed it.' } }));
    expect(container.textContent).toContain('You removed it.');
    click('button');
    expect(calls.shareCloudConnection).toHaveBeenCalledWith('supabase');
  });

  it('has no switch for one that cannot go, and nothing for a host that takes none', () => {
    render(createElement(CloudConnectionLine, { service: 'vercel', share: { state: 'mac-only', fixed: true, reason: 'Why.' } }));
    expect(container.querySelector('input')).toBeNull();
    render(createElement(CloudConnectionLine, { service: 'vercel', share: undefined }));
    expect(container.textContent).toBe('');
  });
});

describe('the notice and the approval sheet', () => {
  it('names what is shared and waits for Got it', () => {
    const title = 'Your Vercel connection will be shared with your cloud';
    const held = status({ listed: true, rows: { vercel: { state: 'pending', reason: 'Waiting for Got it.' } }, notice: true, title });
    render(createElement(NeedsYouCloudConnections, { status: held }));
    expect(container.textContent).toContain(title);
    // What leaves the Mac, the main risk, and the rest on the website.
    expect(container.textContent).toContain('are sent to your cloud host');
    expect(container.textContent).toContain('Whoever controls the host or your Fly account can read them.');
    expect(container.textContent).toContain('Nothing is sent until you press Got it.');
    click('button.settings-link');
    expect(calls.openExternal).toHaveBeenCalledWith(CONNECTIONS_DOCS);
    click('button.primary');
    expect(calls.ackCloudConnectionsNotice).toHaveBeenCalled();
    expect(cloudHasRows(held)).toBe(true);
  });

  it('shows no notice once told, nor on the sheet, which lists the switches instead', () => {
    const rows = { vercel: { state: 'pending' as const }, supabase: { state: 'pending' as const } };
    render(createElement(NeedsYouCloudConnections, { status: status({ listed: true, rows, notice: false, title: '' }) }));
    expect(container.textContent).toBe('');
    render(createElement(CloudConnectionApprovalList, { status: status({ listed: true, rows, notice: false, title: '' }, 'approve') }));
    expect(container.querySelectorAll('input')).toHaveLength(2);
    expect(container.textContent).not.toContain('Not sent');
    render(createElement(CloudConnectionApprovalList, { status: status({ listed: true, rows: {}, notice: false, title: '' }, 'approve') }));
    expect(container.textContent).toBe('');
  });

  it('says beside the copy consent that connected tokens are starred and left out, only for a host that takes them', async () => {
    let push: (next: MacCloudStatus) => void = () => undefined;
    const listed = (on: boolean) => status({ listed: on, rows: {}, notice: false, title: '' });
    (window as unknown as { sideboard: unknown }).sideboard = {
      getCloudStatus: async () => listed(false),
      onCloudChanged: (apply: typeof push) => void (push = apply),
      getCloudMirror: async () => ({ on: false, idle: false, stopping: false, projects: [], firstSent: [], envFiles: [] }),
    };
    render(createElement(CloudMirror));
    await act(async () => undefined);
    expect(container.textContent).toContain(MIRROR_NOTICE);
    expect(container.textContent).not.toContain(CONNECTIONS_NOT_COPIED);
    await act(async () => push(listed(true)));
    expect(container.textContent).toContain(CONNECTIONS_NOT_COPIED);
  });

  it('never offers to mark a connection cloud-only', () => {
    expect(secretRowView({ id: 'connector:vercel', key: 'Vercel', project: '', version: 2, revoke: null, cloudOnly: false })).toEqual({ hint: ' · connection in your cloud (v2)', markable: false });
  });
});
