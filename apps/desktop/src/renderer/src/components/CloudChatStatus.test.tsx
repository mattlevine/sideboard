// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { CloudChatStatus } from './CloudChatStatus';

describe('a message that is not delivered yet', () => {
  it('is cancelled by "Don’t send" alone, never by stopping the chat', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const settleCloudSend = vi.fn(async () => undefined);
    const stopThread = vi.fn(async () => undefined);
    Object.assign(window, { sideboard: { settleCloudSend, stopThread } });
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const cloud = { worktree: 'ready' as const, pending: [{ opId: 'op-1', text: 'and then this', state: 'waiting' as const }] };
    await act(async () => root.render(createElement(CloudChatStatus, { threadId: 't', cloud, status: 'running' })));
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Don’t send')!;
    await act(async () => button.click());
    expect(settleCloudSend).toHaveBeenCalledWith('t', 'op-1', 'cancel');
    expect(stopThread).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });
});
