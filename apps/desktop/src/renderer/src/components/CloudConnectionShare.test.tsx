// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { MacCloudStatus } from '@sideboard-ai/core';
import { cloudHasRows } from '../lib/cloud-status';
import { secretRowView } from './CloudAccessSettings';
import { CloudConnectionApprovalList, CloudConnectionLine, NeedsYouCloudConnections } from './CloudConnectionShare';
import { mirrorNotice } from './CloudMirror';

// Connected tokens are shared with the cloud unless marked This Mac only (self-hosted-cloud.md §28).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const status = (connections: MacCloudStatus['connections'], view = 'none'): MacCloudStatus => ({ view: { kind: view }, connections }) as unknown as MacCloudStatus;

let container: HTMLElement;
let root: Root;
const calls = {
  setCloudConnectionMacOnly: vi.fn(async () => undefined),
  shareCloudConnection: vi.fn(async () => undefined),
  ackCloudConnectionsNotice: vi.fn(async () => undefined),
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
    render(createElement(CloudConnectionLine, { service: 'supabase', share: { state: 'not-shared', reason: 'You removed it from your cloud.' } }));
    expect(container.textContent).toContain('You removed it from your cloud.');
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
    const held = status({ listed: true, rows: { vercel: { state: 'pending', reason: 'Waiting for Got it in Needs you.' } }, notice: true, title });
    render(createElement(NeedsYouCloudConnections, { status: held }));
    expect(container.textContent).toContain(title);
    expect(container.textContent).toContain('not sent until you press Got it');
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

  it('says in the copy consent that connected tokens are starred and left out, only for a host that takes them', () => {
    expect(mirrorNotice(false)).not.toContain('Vercel');
    expect(mirrorNotice(true)).toContain('Vercel and Supabase tokens you have connected, are starred out');
    expect(mirrorNotice(true)).toContain('connected Vercel and Supabase tokens, VPN configs and private keys are left out');
  });

  it('never offers to mark a connection cloud-only', () => {
    expect(secretRowView({ id: 'connector:vercel', key: 'Vercel', project: '', version: 2, revoke: null, cloudOnly: false })).toEqual({ hint: ' · connection in your cloud (v2)', markable: false });
  });
});
