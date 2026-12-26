// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CloudMcpPolicyView, MacCloudStatus, McpServerRecord, McpShare } from '@sideboard-ai/core';
import { cloudHasRows, cloudNeedsYou } from '../lib/cloud-status';
import { CloudMcpPolicyPanel } from './CloudMcpPolicy';
import { McpServerEditor } from './McpServerEditor';
import { CLOUD_OFF_LABEL, CLOUD_SIGN_IN_LABEL, CloudMcpShareLine, NeedsYouCloudMcp } from './CloudMcpShare';

// MCP servers are shared with the cloud unless marked This Mac only (self-hosted-cloud.md §23, M2).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = (id: string, extra: Partial<McpServerRecord> = {}) =>
  ({ id, name: id, enabled: true, transport: 'http', ...extra }) as McpServerRecord;

const servers = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('../lib/mcp-servers-status', () => ({ useMcpServers: () => servers.list }));

const status = (notice: boolean, shares: Record<string, McpShare>): MacCloudStatus =>
  ({ view: { kind: 'none' }, mcpShare: { notice, servers: shares } }) as unknown as MacCloudStatus;

let container: HTMLElement;
let root: Root;
const calls = {
  setMcpServerMacOnly: vi.fn(async () => undefined),
  shareCloudMcp: vi.fn(async () => undefined),
  skipCloudMcpSignIn: vi.fn(async () => undefined),
  ackCloudMcpNotice: vi.fn(async () => undefined),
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

const click = (label: string) => {
  const button = [...container.querySelectorAll('button')].find((b) => b.textContent === label);
  act(() => button?.click());
};

describe('CloudMcpShareLine', () => {
  it('marks a server This Mac only, and unmarks it', () => {
    act(() => root.render(createElement(CloudMcpShareLine, { server: server('a'), share: { state: 'shared' } })));
    expect(container.textContent).toContain('Shared with your cloud');
    expect(container.textContent).toContain('This Mac only');
    act(() => container.querySelector('input')?.click());
    expect(calls.setMcpServerMacOnly).toHaveBeenLastCalledWith('a', true);

    act(() => root.render(createElement(CloudMcpShareLine, { server: server('a', { macOnly: true }), share: { state: 'mac-only' } })));
    act(() => container.querySelector('input')?.click());
    expect(calls.setMcpServerMacOnly).toHaveBeenLastCalledWith('a', false);
  });

  it('offers no switch for a server that cannot move, and says why', () => {
    const share: McpShare = { state: 'mac-only', fixed: true, reason: 'it runs on this Mac' };
    act(() => root.render(createElement(CloudMcpShareLine, { server: server('a'), share })));
    expect(container.textContent).toContain('This Mac only · it runs on this Mac');
    expect(container.querySelector('input')).toBeNull();
  });

  it('offers Share for one not sent, and Skip while the browser is waited on', () => {
    act(() => root.render(createElement(CloudMcpShareLine, { server: server('a'), share: { state: 'not-shared' } })));
    click('Share');
    expect(calls.shareCloudMcp).toHaveBeenCalledWith('a');
    act(() => root.render(createElement(CloudMcpShareLine, { server: server('a'), share: { state: 'signing-in' } })));
    click('Skip');
    expect(calls.skipCloudMcpSignIn).toHaveBeenCalledWith('a');
  });
});

describe('NeedsYouCloudMcp', () => {
  it('tells the person once that servers are shared, until Got it', () => {
    servers.list = [server('a'), server('b', { enabled: false })];
    act(() => root.render(createElement(NeedsYouCloudMcp, { status: status(true, { a: { state: 'shared' } }) })));
    expect(container.textContent).toContain('Your MCP servers are shared with your cloud');
    expect(container.querySelectorAll('code')).toHaveLength(1);
    click('Got it');
    expect(calls.ackCloudMcpNotice).toHaveBeenCalled();
    act(() => root.render(createElement(NeedsYouCloudMcp, { status: status(false, { a: { state: 'shared' } }) })));
    expect(container.textContent).toBe('');
  });

  it('shows a sign-in that is waiting on the browser', () => {
    servers.list = [server('a'), server('b')];
    act(() => root.render(createElement(NeedsYouCloudMcp, { status: status(false, { a: { state: 'signing-in' }, b: { state: 'shared' } }) })));
    expect(container.textContent).toContain('Signing in for your cloud');
    expect([...container.querySelectorAll('code')].map((c) => c.textContent)).toEqual(['a']);
  });
});

describe('what the cloud host says about a server', () => {
  const view: CloudMcpPolicyView = {
    version: 'v1',
    projects: {},
    servers: [
      { id: 'a', name: 'a', project: '', enabled: false, tools: { mode: 'all' }, marks: {}, listed: [] },
      { id: 'b', name: 'b', project: '', enabled: true, tools: { mode: 'all' }, marks: {}, listed: [] },
    ],
  };
  const panel = (needsSignIn: string[]) =>
    createElement(CloudMcpPolicyPanel, { view, needsSignIn, busy: false, message: null, prompt: null, onRequest: () => undefined, onConfirm: () => undefined, onCancel: () => undefined });

  it('has one label for off and one for sign-in, the same on Connectors and Settings → Cloud', () => {
    act(() => root.render(createElement(CloudMcpShareLine, { server: server('a'), share: { state: 'off-in-cloud' } })));
    expect(container.textContent).toContain(CLOUD_OFF_LABEL);
    expect(container.textContent).not.toContain('Shared');
    act(() => root.render(createElement(CloudMcpShareLine, { server: server('b'), share: { state: 'needs-sign-in' } })));
    expect(container.textContent).toContain(CLOUD_SIGN_IN_LABEL);
    click('Sign in');
    expect(calls.shareCloudMcp).toHaveBeenCalledWith('b');

    act(() => root.render(panel(['b'])));
    const hints = [...container.querySelectorAll('.cloud-mcp-server .settings-toggle-row p')].map((p) => p.textContent);
    expect(hints).toEqual([`All projects · ${CLOUD_OFF_LABEL}`, `All projects · ${CLOUD_SIGN_IN_LABEL}`]);
  });

  it('puts a Needs you card up for a dead sign-in, which counts as needing the person', () => {
    servers.list = [server('a'), server('b')];
    const dead = status(false, { a: { state: 'shared' }, b: { state: 'needs-sign-in', reason: 'Your cloud’s sign-in stopped working.' } });
    act(() => root.render(createElement(NeedsYouCloudMcp, { status: dead })));
    expect(container.textContent).toContain('b needs sign-in for your cloud');
    expect(container.textContent).not.toContain('a needs sign-in');
    click('Sign in');
    expect(calls.shareCloudMcp).toHaveBeenCalledWith('b');
    expect([cloudNeedsYou(dead), cloudHasRows(dead)]).toEqual([true, true]);
    expect(cloudNeedsYou(status(false, { a: { state: 'off-in-cloud' } }))).toBe(false);
  });
});

describe('the add form', () => {
  const type = (placeholder: string, value: string) => {
    const input = container.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const form = (onSave: () => void, extra: { cloud?: boolean; server?: McpServerRecord } = {}) =>
    createElement(McpServerEditor, { server: extra.server ?? null, cloud: extra.cloud, projects: [], busy: false, onSave, onCancel: () => undefined });
  const fill = () => {
    type('everything', 'tools');
    type('npx', 'npx');
  };

  it('keeps a new server off the cloud from the start when This Mac only is checked', () => {
    const onSave = vi.fn();
    act(() => root.render(form(onSave, { cloud: true })));
    fill();
    click('Add server');
    expect(onSave.mock.lastCall![0]).not.toHaveProperty('macOnly');
    act(() => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    click('Add server');
    expect(onSave.mock.lastCall![0]).toMatchObject({ macOnly: true });
  });

  it('has no box without a cloud, or when editing (the server’s row has the switch)', () => {
    act(() => root.render(form(vi.fn())));
    expect(container.textContent).not.toContain('This Mac only');
    act(() => root.render(form(vi.fn(), { cloud: true, server: server('a') })));
    expect(container.textContent).not.toContain('This Mac only');
  });
});
