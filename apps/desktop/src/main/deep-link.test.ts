import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  appHandlers: {} as Record<string, (...args: unknown[]) => void>,
  ipcHandlers: {} as Record<string, () => unknown>,
  ready: true,
  packaged: false,
  setDefault: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    on: (name: string, fn: (...args: unknown[]) => void) => {
      h.appHandlers[name] = fn;
    },
    isReady: () => h.ready,
    get isPackaged() {
      return h.packaged;
    },
    setAsDefaultProtocolClient: h.setDefault,
  },
  ipcMain: {
    handle: (name: string, fn: () => unknown) => {
      h.ipcHandlers[name] = fn;
    },
  },
}));

const { chatIdFromDeepLink, installDeepLinks } = await import('./deep-link');

function fakeWindow(loading = false) {
  const send = vi.fn();
  return { send, win: { isDestroyed: () => false, webContents: { isLoading: () => loading, send } } };
}

function openUrl(url: string) {
  const preventDefault = vi.fn();
  h.appHandlers['open-url']!({ preventDefault }, url);
  return preventDefault;
}

describe('chatIdFromDeepLink', () => {
  it('takes chat and legacy thread links only', () => {
    expect(chatIdFromDeepLink('sideboard://chat/abc-123_X')).toBe('abc-123_X');
    expect(chatIdFromDeepLink('sideboard://thread/abc/')).toBe('abc');
    expect(chatIdFromDeepLink('sideboard://artifact/Report')).toBeNull();
    expect(chatIdFromDeepLink('sideboard://file/src/a.ts')).toBeNull();
    expect(chatIdFromDeepLink('sideboard://chat/a/../b')).toBeNull();
    expect(chatIdFromDeepLink('https://example.com/chat/abc')).toBeNull();
  });
});

describe('installDeepLinks', () => {
  beforeEach(() => {
    h.appHandlers = {};
    h.ipcHandlers = {};
    h.ready = true;
    h.packaged = false;
    h.setDefault.mockClear();
  });

  it('sends a chat link to a loaded window', () => {
    const w = fakeWindow();
    installDeepLinks(() => w.win as never);
    expect(openUrl('sideboard://chat/c1')).toHaveBeenCalled();
    expect(w.send).toHaveBeenCalledWith('deep-link:chat', 'c1');
    expect(h.ipcHandlers['deep-link:take']!()).toBeNull();
  });

  it('holds the link for the renderer on a cold launch, and hands it over once', () => {
    h.ready = false;
    const getWindow = vi.fn();
    installDeepLinks(getWindow);
    openUrl('sideboard://chat/c2');
    expect(getWindow).not.toHaveBeenCalled();
    expect(h.ipcHandlers['deep-link:take']!()).toBe('c2');
    expect(h.ipcHandlers['deep-link:take']!()).toBeNull();
  });

  it('holds the link while the window is still loading', () => {
    const w = fakeWindow(true);
    installDeepLinks(() => w.win as never);
    openUrl('sideboard://chat/c3');
    expect(w.send).not.toHaveBeenCalled();
    expect(h.ipcHandlers['deep-link:take']!()).toBe('c3');
  });

  it('ignores links that are not chat links', () => {
    const w = fakeWindow();
    const getWindow = vi.fn(() => w.win as never);
    installDeepLinks(getWindow);
    openUrl('sideboard://artifact/Report');
    expect(getWindow).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
  });

  it('claims the scheme only in the packaged app', () => {
    installDeepLinks(() => null);
    expect(h.setDefault).not.toHaveBeenCalled();
    h.packaged = true;
    installDeepLinks(() => null);
    expect(h.setDefault).toHaveBeenCalledWith('sideboard');
  });
});
