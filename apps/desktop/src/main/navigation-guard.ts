/**
 * The preload bridge (`window.sideboard`) comes with whatever document a window
 * holds, so no window may leave the app's own page. A link in agent-written
 * content (mermaid, markdown, PR HTML, a form, a meta refresh) is otherwise
 * enough to hand the bridge to a web page.
 */

import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { externalLinkUrl } from './external-links';

/** The parts of Electron's `WebContents` the guard touches. */
export interface GuardedContents {
  on(event: string, listener: (...args: never[]) => void): unknown;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void;
}

export interface NavigationGuardOptions {
  /** The one URL a Sideboard window may hold: the Vite dev server or the packaged index.html. */
  appUrl: string;
  openExternal: (url: string) => unknown;
}

/** The URL if it is http(s), the only kind a page in the URL preview may hand to the system. */
export function externalWebUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/** Same document as the app page (a reload). A hash is in-page; anything else differs. */
export function isAppPage(raw: string, appUrl: string): boolean {
  try {
    const next = new URL(raw);
    const app = new URL(appUrl);
    next.hash = '';
    app.hash = '';
    // `loadFile` and `pathToFileURL` can escape the same path differently.
    if (next.protocol === 'file:' && app.protocol === 'file:') {
      return next.host === app.host && !next.search && fileURLToPath(next) === fileURLToPath(app);
    }
    return next.href === app.href;
  } catch {
    return false;
  }
}

/**
 * Contents that are a browser on purpose (the in-app URL preview): no preload,
 * sandboxed, so they may move between web pages.
 */
const browsing = new WeakSet<object>();

export function allowWebBrowsing(contents: object): void {
  browsing.add(contents);
}

type NavigationEvent = { preventDefault: () => void; url?: string; isMainFrame?: boolean };

/** Install on every `web-contents-created`. */
export function guardWebContents(contents: GuardedContents, options: NavigationGuardOptions): void {
  const open = (raw: string) => {
    // A link in the app's own page may also start an email; a page in the preview may not.
    const url = browsing.has(contents) ? externalWebUrl(raw) : externalLinkUrl(raw);
    if (url) void options.openExternal(url);
  };

  const guard = (event: NavigationEvent, legacyUrl: string) => {
    const url = event.url ?? legacyUrl;
    if (browsing.has(contents)) {
      // A web page in the preview still may not reach the disk or another app.
      if (!/^(https?|about|blob|data):/i.test(url)) event.preventDefault();
      return;
    }
    if (isAppPage(url, options.appUrl)) return;
    event.preventDefault();
    open(url);
  };

  contents.on('will-navigate', guard);
  contents.on('will-redirect', ((event: NavigationEvent, legacyUrl: string, _inPage: boolean, legacyMain: boolean) => {
    // A redirect inside a preview iframe stays in that iframe (no preload there).
    if ((event.isMainFrame ?? legacyMain) === false) return;
    guard(event, legacyUrl);
  }) as (...args: never[]) => void);
  contents.on('will-attach-webview', ((event: NavigationEvent) => {
    event.preventDefault();
  }) as (...args: never[]) => void);
  contents.setWindowOpenHandler(({ url }) => {
    open(url);
    return { action: 'deny' };
  });
}

/**
 * What the main window loads; `createWindow` and the guard share it so they cannot drift.
 * A packaged app ignores the dev-server variable: nothing in the environment redirects it.
 */
export function appPageUrl(mainDir: string, packaged: boolean): string {
  const devServer = packaged ? undefined : process.env.ELECTRON_RENDERER_URL;
  return devServer || pathToFileURL(join(mainDir, '../renderer/index.html')).href;
}

/** Call before the first window: covers every webContents the app creates. */
export function installNavigationGuard(
  app: { on(event: 'web-contents-created', listener: (event: unknown, contents: GuardedContents) => void): unknown },
  options: NavigationGuardOptions,
): void {
  app.on('web-contents-created', (_event, contents) => guardWebContents(contents, options));
}
