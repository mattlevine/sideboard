// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CloudResponderView, ResponderDraft } from '@sideboard-ai/core';
import { CloudResponder } from './CloudResponder';
import { responderDraft, responderForm } from './cloud-responder-form';

// What an AI in the person's cloud may do about an automation's alert (F17).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const draft: ResponderDraft = {
  model: 'claude-opus-5-6',
  mode: 'ask',
  maxCallsPerDay: 20,
  tools: [],
  protected: { addresses: [], accounts: [], keys: [] },
  keys: {},
};
const off: CloudResponderView = {
  id: 'auto-1',
  state: 'off',
  status: 'Off. Alerts are pushed to you and nothing responds.',
  approvedAt: null,
  draft,
  savedKeys: [],
  warnings: [],
};

let container: HTMLElement;
let root: Root;
let shown: CloudResponderView | null = off;
const approveCloudResponder = vi.fn(async (_id: string, _draft: ResponderDraft) => ({ saved: true }));
const stopCloudResponder = vi.fn(async () => undefined);
beforeEach(() => {
  approveCloudResponder.mockClear();
  shown = off;
  (window as unknown as { sideboard: unknown }).sideboard = {
    getCloudResponder: async () => shown,
    approveCloudResponder,
    stopCloudResponder,
    onCloudChanged: () => () => {},
    onSchedulesChanged: () => () => {},
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = () => act(async () => root.render(createElement(CloudResponder, { id: 'auto-1' })));
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label)!;

describe('the responder part of Cloud runs', () => {
  it('shows nothing while the host cannot run automations', async () => {
    shown = null;
    await render();
    expect(container.innerHTML).toBe('');
  });

  it('is off until the person sets it up, then asks before acting unless they pick otherwise', async () => {
    await render();
    expect(container.querySelector('input[type="password"]')).toBeNull();
    await act(async () => (container.querySelector('input[type="checkbox"]') as HTMLInputElement).click());
    // The model key is asked for before any tool.
    expect(container.textContent).toContain('ANTHROPIC_API_KEY (the model)');
    await act(async () => button('Review and approve responder').click());
    expect(approveCloudResponder).toHaveBeenCalledWith('auto-1', { ...draft, keys: { ANTHROPIC_API_KEY: { expires: '' } } });
    expect(button('Turn off responder')).toBeUndefined();
  });

  it('shows what is approved without any key value, and turns it off', async () => {
    shown = {
      ...off,
      state: 'ready',
      status: 'On. Every action waits for your Approve.',
      approvedAt: 1,
      savedKeys: ['ANTHROPIC_API_KEY', 'SUPABASE_SECRET_KEY'],
      draft: {
        ...draft,
        tools: [{ kind: 'supabase-ban', keyName: 'SUPABASE_SECRET_KEY', projectRef: 'exampleprojectref', legacyServiceRole: false, maxPerAlert: 1, maxPerDay: 5 }],
        keys: { ANTHROPIC_API_KEY: { expires: '2099-01-01' }, SUPABASE_SECRET_KEY: { expires: '2099-01-01', vendorId: 'key_0001abc' } },
      },
    };
    await render();
    for (const input of container.querySelectorAll<HTMLInputElement>('input[type="password"]')) {
      expect(input.value).toBe('');
      expect(input.placeholder).toContain('Saved');
    }
    await act(async () => button('Review and approve responder again').click());
    expect(approveCloudResponder).toHaveBeenCalledWith('auto-1', shown.draft);
    await act(async () => button('Turn off responder').click());
    expect(stopCloudResponder).toHaveBeenCalledWith('auto-1');
  });

  it('keeps a written-out request and its headers through the form', () => {
    const written: ResponderDraft = {
      ...draft,
      mode: 'act',
      tools: [
        {
          kind: 'action',
          name: 'block',
          description: 'Block one address.',
          value: 'address',
          keyName: 'FIREWALL',
          maxPerAlert: 2,
          maxPerDay: 3,
          run: { method: 'POST', url: 'https://api.example.com/blocks', headers: { authorization: 'Bearer {key}', 'x-team': 'a:b' }, body: '{"ip":"{value}"}' },
          undo: null,
        },
      ],
      protected: { addresses: ['198.51.100.0/24'], accounts: ['acct_000123'], keys: [] },
      keys: { ANTHROPIC_API_KEY: { expires: '2099-01-01' }, FIREWALL: { expires: '2099-01-01' } },
    };
    expect(responderDraft(responderForm(written))).toEqual(written);
  });
});
