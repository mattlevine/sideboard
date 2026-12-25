// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { EmbeddedTerminal } from './EmbeddedTerminal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Options = { linkHandler?: { activate: (event: unknown, uri: string) => void } };
const seen = vi.hoisted(() => ({ options: null as null | Options }));

// The options are all this needs; throwing leaves the pane on its plain fallback (no canvas here).
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    constructor(options: Options) {
      seen.options = options;
      throw new Error('no canvas');
    }
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class {} }));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

let root: Root | null = null;
afterEach(() => act(() => root?.unmount()));

describe('a terminal link', () => {
  it('opens http(s) through the app, not window.open', async () => {
    const openExternal = vi.fn(async (_url: string) => {});
    (window as unknown as { sideboard: object }).sideboard = {
      openExternal,
      terminal: {
        start: async () => ({ id: 't' }),
        onData: () => () => {},
        onExit: () => () => {},
        write: async () => {},
      },
    };
    const open = vi.spyOn(window, 'open');
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await act(async () => root!.render(createElement(EmbeddedTerminal, { threadId: 'x', worktreePath: '/w' })));
    await vi.waitFor(() => expect(seen.options).not.toBeNull());

    const { activate } = seen.options!.linkHandler!;
    activate({}, 'file:///etc/passwd');
    activate({}, 'x-apple.systempreferences:com.apple.preference');
    activate({}, 'mailto:a@example.com');
    expect(openExternal).not.toHaveBeenCalled();
    activate({}, 'https://example.com/a');
    expect(openExternal.mock.calls).toEqual([['https://example.com/a']]);
    expect(open).not.toHaveBeenCalled();
  });
});
