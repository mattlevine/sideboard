// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { cloudChatBadges, useCloudChat, type CloudChat } from './CloudChatStatus';
import { CloudIcons } from './CloudIcon';

const CloudChatStatus = ({ threadId = 'chat', cloud, status }: { threadId?: string; cloud: CloudChat; status: string }) => createElement(CloudIcons, { badges: cloudChatBadges(threadId, cloud, status) });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const show = (cloud: CloudChat, status: string) => {
  act(() => root.render(createElement(CloudChatStatus, { cloud, status })));
  return container.textContent;
};

describe('a cloud chat in the chat pane', () => {
  it('labels a running turn as running in the cloud, and says nothing for a chat of this Mac', () => {
    expect(show({ worktree: 'ready' }, 'running')).toBe('Running in your cloud');
    expect(show({ worktree: 'ready' }, 'idle')).toBe('');
    expect(show(null, 'running')).toBe('');
    expect(show({ worktree: 'failed', why: 'no such branch' }, 'idle')).toContain('could not be made: no such branch');
  });

  it('tells the Mac the chat was opened, and asks again until its copy is there', async () => {
    vi.useFakeTimers();
    let answer: CloudChat = { worktree: 'making' };
    const openCloudChat = vi.fn(async () => answer);
    (window as unknown as { sideboard: unknown }).sideboard = { openCloudChat };
    const Pane = () => createElement(CloudChatStatus, { cloud: useCloudChat('chat', 't1', 'idle'), status: 'idle' });
    await act(async () => root.render(createElement(Pane)));
    expect(openCloudChat).toHaveBeenCalledWith('chat');
    expect(container.textContent).toContain('Making this Mac’s copy');
    answer = { worktree: 'ready' };
    await act(async () => void (await vi.advanceTimersByTimeAsync(2000)));
    expect(container.textContent).toBe('');
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(openCloudChat).toHaveBeenCalledTimes(2);
  });

  it('cancels an undelivered message with "Don’t send" alone, never by stopping the chat', async () => {
    const settleCloudSend = vi.fn(async () => undefined);
    const stopThread = vi.fn(async () => undefined);
    (window as unknown as { sideboard: unknown }).sideboard = { settleCloudSend, stopThread };
    const cloud: CloudChat = { worktree: 'ready', pending: [{ opId: 'op-1', text: 'and then this', state: 'waiting' }] };
    act(() => root.render(createElement(CloudChatStatus, { threadId: 't', cloud, status: 'running' })));
    // The button is in the popover of the message's icon.
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Message not delivered yet"]')!.click());
    const button = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Don’t send')!;
    await act(async () => button.click());
    expect(settleCloudSend).toHaveBeenCalledWith('t', 'op-1', 'cancel');
    expect(stopThread).not.toHaveBeenCalled();
  });
});
