import { createPrivateKey, sign as rsaSign } from 'node:crypto';

/**
 * The person's GitHub App, as the cloud host uses it (docs/system/self-hosted-cloud.md
 * §2.5): the app's private key signs a short JWT, the JWT buys an installation
 * token for one repo, and that token, which GitHub ends after an hour, is the
 * only GitHub credential the host ever sends. The key never leaves the host.
 */

export type GithubApp = {
  appId: number;
  clientId: string;
  slug: string;
  name: string;
  htmlUrl: string;
  /** PEM. Sealed in the vault; never in a status, a log or a reply. */
  pem: string;
  createdAt: number;
};

/** What a device may see of the app. */
export type GithubAppView = { appId: number; slug: string; name: string; htmlUrl: string; installUrl: string };

/** Where GitHub is. Tests point both at a fake. */
export type GithubUpstream = {
  /** The REST and GraphQL origin. */
  api: string;
  /** The git smart-HTTP origin. */
  git: string;
};

export const GITHUB_UPSTREAM: GithubUpstream = { api: 'https://api.github.com', git: 'https://github.com' };

/**
 * What the app asks for, at registration and in every installation token.
 * Deliberately not `workflows` (a pushed workflow runs with a token that can
 * merge) and not `actions: write` (dispatching one is the same).
 */
export const APP_PERMISSIONS: Record<string, 'read' | 'write'> = {
  contents: 'write',
  pull_requests: 'write',
  issues: 'write',
  actions: 'read',
  checks: 'read',
  statuses: 'read',
};

export const API_VERSION = '2022-11-28';
export const USER_AGENT = 'sideboard-cloud-host';
/** A token is replaced this long before GitHub would end it. */
const TOKEN_MARGIN_MS = 5 * 60_000;

export function appView(app: GithubApp): GithubAppView {
  return { appId: app.appId, slug: app.slug, name: app.name, htmlUrl: app.htmlUrl, installUrl: `https://github.com/apps/${encodeURIComponent(app.slug)}/installations/new` };
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

/** RS256, issued a minute in the past for clock drift, good for under ten minutes (GitHub's limit). */
export function appJwt(app: Pick<GithubApp, 'clientId' | 'appId' | 'pem'>, now: number): string {
  const iat = Math.floor(now / 1000) - 60;
  const head = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat, exp: iat + 9 * 60, iss: app.clientId || String(app.appId) })}`;
  return `${head}.${rsaSign('sha256', Buffer.from(head), createPrivateKey(app.pem)).toString('base64url')}`;
}

export function githubHeaders(authorization: string): Record<string, string> {
  return { authorization, accept: 'application/vnd.github+json', 'x-github-api-version': API_VERSION, 'user-agent': USER_AGENT };
}

/** Exchange a manifest `code` for the new app. The one moment the PEM crosses the network: GitHub to this host. */
export async function convertManifest(upstream: GithubUpstream, code: string, now: number): Promise<GithubApp> {
  if (!/^[A-Za-z0-9_.-]{1,256}$/.test(code)) throw new Error('that is not a GitHub app code');
  const res = await fetch(`${upstream.api}/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: 'POST',
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': API_VERSION, 'user-agent': USER_AGENT },
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`GitHub refused the app code (${res.status}). The code lasts one hour and works once.`);
  const body = (await res.json()) as Record<string, unknown>;
  const { id, slug, client_id: clientId, pem, html_url: htmlUrl, name } = body;
  if (typeof id !== 'number' || typeof slug !== 'string' || typeof pem !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(slug)) throw new Error('GitHub’s answer did not describe an app');
  createPrivateKey(pem); // a key we cannot sign with is refused now, not at the first push
  // client_secret and webhook_secret are not kept: nothing here signs anyone in or receives webhooks.
  return { appId: id, slug, pem, clientId: typeof clientId === 'string' ? clientId : '', name: typeof name === 'string' ? name.slice(0, 100) : slug, htmlUrl: typeof htmlUrl === 'string' ? htmlUrl.slice(0, 300) : '', createdAt: now };
}

export class NotInstalledError extends Error {
  constructor(
    readonly repo: string,
    installUrl: string,
  ) {
    super(`the GitHub App is not installed on ${repo}. Install it at ${installUrl}`);
  }
}

type Cached = { token: string; expiresAt: number };

/** One-hour tokens, one repo each, kept in memory only. */
export class InstallationTokens {
  private readonly cache = new Map<string, Cached>();
  private epoch = 0;

  constructor(
    private readonly app: () => GithubApp | null,
    private readonly upstream: () => GithubUpstream,
    private readonly now: () => number,
    private readonly audit: (event: string, data: Record<string, string | number>) => void,
  ) {}

  /** A token for exactly this repo, or an error that says what the person has to do. */
  async forRepo(repo: string): Promise<string> {
    const app = this.app();
    if (!app) throw new Error('this cloud has no GitHub App yet. On your Mac: Settings → Cloud → Create GitHub App');
    const key = `${app.appId}:${repo.toLowerCase()}`;
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt - TOKEN_MARGIN_MS > this.now()) return hit.token;
    const epoch = this.epoch;
    const { api } = this.upstream();
    const [owner, name] = repo.split('/') as [string, string];
    const headers = githubHeaders(`Bearer ${appJwt(app, this.now())}`);
    const found = await fetch(`${api}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`, { headers, redirect: 'error', signal: AbortSignal.timeout(20_000) });
    if (found.status === 404) throw new NotInstalledError(repo, appView(app).installUrl);
    if (!found.ok) throw new Error(`GitHub did not name an installation for ${repo} (${found.status})`);
    const installation = (await found.json()) as { id?: unknown };
    if (typeof installation.id !== 'number') throw new Error(`GitHub did not name an installation for ${repo}`);
    const minted = await fetch(`${api}/app/installations/${installation.id}/access_tokens`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      // Narrowed to this repo: the installation may cover more.
      body: JSON.stringify({ repositories: [name], permissions: APP_PERMISSIONS }),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    if (!minted.ok) throw new Error(`GitHub did not issue a token for ${repo} (${minted.status}). Check the app’s permissions on the installation`);
    const body = (await minted.json()) as { token?: unknown; expires_at?: unknown };
    const expiresAt = typeof body.expires_at === 'string' ? Date.parse(body.expires_at) : NaN;
    if (typeof body.token !== 'string' || !Number.isFinite(expiresAt)) throw new Error(`GitHub did not issue a token for ${repo}`);
    // A Lock or a removed app during the calls above: the token is not kept or used.
    if (epoch !== this.epoch) throw new Error('GitHub access was withdrawn while the token was being made');
    this.cache.set(key, { token: body.token, expiresAt });
    this.audit('github-token', { repo, app: app.appId, until: expiresAt });
    return body.token;
  }

  /** Lock, or the app removed: forget every token, and end each at GitHub (best effort). */
  async dropAll(): Promise<void> {
    this.epoch++;
    const tokens = [...this.cache.values()].map((c) => c.token);
    this.cache.clear();
    const { api } = this.upstream();
    await Promise.allSettled(
      tokens.map((token) => fetch(`${api}/installation/token`, { method: 'DELETE', headers: githubHeaders(`Bearer ${token}`), redirect: 'error', signal: AbortSignal.timeout(5000) })),
    );
  }
}
