import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  allowWebBrowsing,
  appPageUrl,
  externalWebUrl,
  guardWebContents,
  isAppPage,
  type GuardedContents,
} from './navigation-guard';

const APP = pathToFileURL('/Applications/Side board.app/out/renderer/index.html').href;

function guarded(appUrl = APP) {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  let windowOpen: ((details: { url: string }) => { action: 'deny' }) | undefined;
  const contents: GuardedContents = {
    on: (event, listener) => listeners.set(event, listener as (...args: unknown[]) => void),
    setWindowOpenHandler: (handler) => {
      windowOpen = handler;
    },
  };
  const openExternal = vi.fn();
  guardWebContents(contents, { appUrl, openExternal });
  return {
    contents,
    openExternal,
    navigate(url: string, event = 'will-navigate', isMainFrame = true) {
      const preventDefault = vi.fn();
      listeners.get(event)!({ preventDefault, url, isMainFrame }, url, false, isMainFrame);
      return preventDefault.mock.calls.length > 0;
    },
    open: (url: string) => windowOpen!({ url }),
    listeners,
  };
}

describe('guardWebContents', () => {
  it('prevents navigation to an outside URL and sends it to the browser', () => {
    const g = guarded();
    expect(g.navigate('https://attacker.example/x')).toBe(true);
    expect(g.openExternal).toHaveBeenCalledWith('https://attacker.example/x');
  });

  it('prevents other documents without handing them to the system', () => {
    const g = guarded();
    for (const url of [
      'file:///etc/passwd',
      pathToFileURL('/Applications/Side board.app/out/renderer/other.html').href,
      `${APP}?x=1`,
      'sideboard-artifact://html/abc',
      'data:text/html,hi',
      'vscode://file/etc/passwd',
      'x-apple.systempreferences:com.apple.preference',
      'not a url',
    ]) {
      expect(g.navigate(url), url).toBe(true);
    }
    expect(g.openExternal).not.toHaveBeenCalled();
  });

  it('lets the app page reload', () => {
    expect(guarded().navigate(APP)).toBe(false);
    expect(guarded().navigate(`${APP}#section`)).toBe(false);
    const dev = guarded('http://localhost:5173');
    expect(dev.navigate('http://localhost:5173/')).toBe(false);
    expect(dev.navigate('http://localhost:5173/elsewhere')).toBe(true);
    expect(dev.navigate('http://localhost:3000/')).toBe(true);
  });

  it('prevents a main-frame redirect off the app page, not a subframe one', () => {
    const g = guarded();
    expect(g.navigate('https://attacker.example', 'will-redirect')).toBe(true);
    expect(g.navigate('https://cdn.example', 'will-redirect', false)).toBe(false);
  });

  it('denies window.open, opening only web and mail links outside', () => {
    const g = guarded();
    expect(g.open('https://example.com/a')).toEqual({ action: 'deny' });
    expect(g.open('file:///etc/passwd')).toEqual({ action: 'deny' });
    expect(g.open('mailto:a@example.com')).toEqual({ action: 'deny' });
    expect(g.openExternal.mock.calls).toEqual([['https://example.com/a'], ['mailto:a@example.com']]);
  });

  it('refuses webviews', () => {
    const preventDefault = vi.fn();
    guarded().listeners.get('will-attach-webview')!({ preventDefault });
    expect(preventDefault).toHaveBeenCalled();
  });

  it('hands a mailto link to the system, but not one from a page in the preview', () => {
    const app = guarded();
    expect(app.navigate('mailto:a@example.com')).toBe(true);
    expect(app.openExternal).toHaveBeenCalledWith('mailto:a@example.com');
    const preview = guarded();
    allowWebBrowsing(preview.contents);
    expect(preview.navigate('mailto:a@example.com')).toBe(true);
    preview.open('mailto:a@example.com');
    expect(preview.openExternal).not.toHaveBeenCalled();
  });

  it('lets the URL preview browse the web, and nothing else', () => {
    const g = guarded();
    allowWebBrowsing(g.contents);
    expect(g.navigate('https://example.com/login')).toBe(false);
    expect(g.navigate('http://localhost:3000/', 'will-redirect')).toBe(false);
    expect(g.navigate('about:blank')).toBe(false);
    expect(g.navigate('file:///etc/passwd')).toBe(true);
    expect(g.navigate('vscode://file/x', 'will-redirect')).toBe(true);
    expect(g.openExternal).not.toHaveBeenCalled();
  });
});

describe('url helpers', () => {
  it('keeps only http(s) for the system browser', () => {
    expect(externalWebUrl('HTTPS://Example.com')).toBe('https://example.com/');
    expect(externalWebUrl('javascript:alert(1)')).toBeNull();
    expect(externalWebUrl('file:///x')).toBeNull();
  });

  it('matches a packaged page however its path is escaped', () => {
    expect(isAppPage(APP.replace('%20', ' '), APP)).toBe(true);
    expect(isAppPage('https://example.com/index.html', APP)).toBe(false);
  });
});

describe('appPageUrl', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('follows the dev server only when not packaged', () => {
    vi.stubEnv('ELECTRON_RENDERER_URL', 'https://elsewhere.example/');
    expect(appPageUrl('/app/out/main', false)).toBe('https://elsewhere.example/');
    expect(appPageUrl('/app/out/main', true)).toBe(pathToFileURL('/app/out/renderer/index.html').href);
  });
});
