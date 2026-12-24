import { randomBytes } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { APP_PERMISSIONS } from './github/app.js';
import type { CloudClient } from './client/cloud-client.js';
import { changeGithubApp, readGithubApp } from './client/github-app.js';

/**
 * Settings → Cloud → Create GitHub App (docs/system/self-hosted-cloud.md §2.5,
 * S4), with GitHub's app manifest flow, which takes the fewest clicks GitHub
 * allows: the browser posts the app's whole description to GitHub, the person
 * presses "Create GitHub App", GitHub sends a one-hour `code` back to a
 * loopback page on this Mac, and the Mac passes the code to the cloud host.
 * The host converts it, so the private key is only ever on the host. The page
 * then sends the browser to install the app on the chosen repositories.
 */

export type ManifestOptions = {
  client: CloudClient | null;
  openUrl: (url: string) => unknown;
  /** A GitHub organization to own the app; empty for the person's account. */
  organization?: string;
  timeoutMs?: number;
  /** Tests point the form elsewhere. */
  githubWeb?: string;
};

export const GITHUB_ORG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export function appManifest(redirectUrl: string, suffix: string): Record<string, unknown> {
  return {
    // Names are unique across GitHub and at most 34 characters; the person may edit it on GitHub's page.
    name: `Sideboard cloud ${suffix}`,
    url: 'https://www.sideboard.build',
    redirect_url: redirectUrl,
    public: false,
    default_permissions: APP_PERMISSIONS,
    default_events: [],
  };
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function page(res: ServerResponse, status: number, body: string, nonce?: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    // No `form-action`: a browser holds it against redirects too, and GitHub may send the person to their sign-in first.
    'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'${nonce ? `; script-src 'nonce-${nonce}'` : ''}`,
  });
  res.end(`<!doctype html><meta charset="utf-8"><title>Sideboard</title><body style="font:16px system-ui;margin:3em;max-width:36em">${body}`);
}

let cancelPrevious: (() => void) | null = null;

/** Resolves when the app is made (or not). A second call ends the first. */
export async function createGithubAppInBrowser(opts: ManifestOptions): Promise<{ ok: boolean; message: string }> {
  if (!opts.client?.role) return { ok: false, message: 'Your cloud host is not connected.' };
  const org = opts.organization?.trim() ?? '';
  if (org && !GITHUB_ORG_RE.test(org)) return { ok: false, message: 'That is not a GitHub organization name.' };
  cancelPrevious?.();
  const web = opts.githubWeb ?? 'https://github.com';
  const secret = randomBytes(16).toString('hex');
  const state = randomBytes(16).toString('hex');

  return new Promise((resolve) => {
    let used = false;
    const server = createServer((req, res) => {
      const port = (server.address() as AddressInfo).port;
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
      // Only this address by this name (no DNS rebinding), and only the unguessable path.
      if (req.headers.host !== `127.0.0.1:${port}` || req.method !== 'GET') return page(res, 404, 'Not found.');
      if (url.pathname === `/${secret}/start`) {
        const manifest = appManifest(`http://127.0.0.1:${port}/${secret}/done`, randomBytes(3).toString('hex'));
        const action = `${web}${org ? `/organizations/${org}` : ''}/settings/apps/new?state=${state}`;
        const nonce = randomBytes(12).toString('base64');
        return page(res, 200, `<p>Opening GitHub…</p><form method="post" action="${escape(action)}"><input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest))}"><button>Continue to GitHub</button></form><script nonce="${nonce}">document.forms[0].submit()</script>`, nonce);
      }
      if (url.pathname !== `/${secret}/done`) return page(res, 404, 'Not found.');
      const code = url.searchParams.get('code') ?? '';
      if (url.searchParams.get('state') !== state || !code || used) return page(res, 400, 'This link is not for the app you are creating. Start again from Sideboard.');
      used = true;
      void changeGithubApp(opts.client, { code }).then((r) => {
        if (r.ok && r.app) {
          res.writeHead(302, { location: r.app.installUrl, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
          res.end();
          done({ ok: true, message: 'GitHub App created. Finish in the browser: install it on the repositories your cloud works on.' });
        } else {
          page(res, 502, `<p>${escape(r.message)}</p><p>Start again from Sideboard.</p>`);
          done({ ok: false, message: r.message });
        }
      });
    });
    const timer = setTimeout(() => done({ ok: false, message: 'GitHub did not send you back in time. Try again.' }), opts.timeoutMs ?? 15 * 60_000);
    timer.unref?.();
    let finished = false;
    function done(result: { ok: boolean; message: string }) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      cancelPrevious = null;
      server.close();
      server.closeIdleConnections?.();
      resolve(result);
    }
    cancelPrevious = () => done({ ok: false, message: 'Started again.' });
    server.on('error', (err) => done({ ok: false, message: err.message }));
    server.listen(0, '127.0.0.1', () => {
      void Promise.resolve(opts.openUrl(`http://127.0.0.1:${(server.address() as AddressInfo).port}/${secret}/start`)).catch((err: Error) => done({ ok: false, message: err.message }));
    });
  });
}

/** Settings → Cloud → GitHub, for the Mac's cloud agent. The browser does GitHub's half; the key is made for and kept on the host. */
export function macGithubApp(client: () => CloudClient | null, openUrl: ManifestOptions['openUrl'] | undefined) {
  return {
    read: () => readGithubApp(client()),
    create: (organization?: string): Promise<{ ok: boolean; message: string }> =>
      openUrl ? createGithubAppInBrowser({ client: client(), openUrl, ...(organization ? { organization } : {}) }) : Promise.resolve({ ok: false, message: 'Create the GitHub App from the desktop app.' }),
    remove: () => changeGithubApp(client(), { remove: true }),
  };
}
