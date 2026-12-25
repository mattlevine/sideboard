import { createPrivateKey, sign as rsaSign } from 'node:crypto';

/**
 * The person's GitHub Apps, as the cloud host uses them (docs/system/self-hosted-cloud.md
 * §2.5): one private app per account that owns repos, because GitHub installs a
 * private app only there. An app's private key signs a short JWT, the JWT buys an installation
 * token for one repo, and that token, which GitHub ends after an hour, is the
 * only GitHub credential the host ever sends. The key never leaves the host.
 */

export type GithubApp = {
  appId: number;
  /** The user or organization that owns it: the only account it can be installed on. */
  owner: string;
  clientId: string;
  slug: string;
  name: string;
  htmlUrl: string;
  /** PEM. Sealed in the vault; never in a status, a log or a reply. */
  pem: string;
  createdAt: number;
};

/** What a device may see of an app. */
export type GithubAppView = { appId: number; owner: string; slug: string; name: string; htmlUrl: string; installUrl: string };

/** A repo of a cloud workspace that no app reaches, and why. */
export type GithubGap = { repo: string; owner: string; reason: 'no-app' | 'not-installed'; installUrl?: string };
/** `checked`: the repos GitHub just confirmed an app is installed on (only when a status asked for a check). */
export type GithubView = { apps: GithubAppView[]; missing: GithubGap[]; checked?: string[] };

export const ownerOf = (repo: string): string => repo.split('/')[0]!;

/** Where GitHub is. Tests point both at a fake. */
export type GithubUpstream = {
  /** The REST and GraphQL origin. */
  api: string;
  /** The git smart-HTTP origin. */
  git: string;
  /** The origin of GitHub's other hosts (codeload, raw files, release downloads). */
  other(host: string): string;
};

export const GITHUB_UPSTREAM: GithubUpstream = { api: 'https://api.github.com', git: 'https://github.com', other: (host) => `https://${host}` };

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
  return { appId: app.appId, owner: app.owner, slug: app.slug, name: app.name, htmlUrl: app.htmlUrl, installUrl: `https://github.com/apps/${encodeURIComponent(app.slug)}/installations/new` };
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
  const owner = (body.owner as { login?: unknown } | null | undefined)?.login;
  if (typeof id !== 'number' || typeof slug !== 'string' || typeof pem !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(slug)) throw new Error('GitHub’s answer did not describe an app');
  if (typeof owner !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(owner)) throw new Error('GitHub’s answer did not say who owns the app');
  createPrivateKey(pem); // a key we cannot sign with is refused now, not at the first push
  // client_secret and webhook_secret are not kept: nothing here signs anyone in or receives webhooks.
  return { appId: id, owner, slug, pem, clientId: typeof clientId === 'string' ? clientId : '', name: typeof name === 'string' ? name.slice(0, 100) : slug, htmlUrl: typeof htmlUrl === 'string' ? htmlUrl.slice(0, 300) : '', createdAt: now };
}

/** No app reaches the repo: a public one still reads anonymously, and nothing is written. */
export class Unavailable extends Error {}

export class NoAppError extends Unavailable {
  constructor(repo: string) {
    const owner = ownerOf(repo);
    super(`${repo} has no GitHub App: none of yours belongs to ${owner}. On your Mac: Settings → Cloud → GitHub, press Create GitHub App for ${owner}`);
  }
}

export class NotInstalledError extends Unavailable {
  constructor(repo: string, installUrl: string) {
    super(`the GitHub App for ${ownerOf(repo)} is not installed on ${repo}. Install it at ${installUrl}`);
  }
}

type Cached = { token: string; expiresAt: number };

/** One-hour tokens, one repo each, kept in memory only. */
export class InstallationTokens {
  private readonly cache = new Map<string, Cached>();
  private epoch = 0;
  /** Repos (lower case) whose app GitHub last said is not installed on them. */
  readonly uninstalled = new Set<string>();

  constructor(
    private readonly app: (owner: string) => GithubApp | null,
    private readonly upstream: () => GithubUpstream,
    private readonly now: () => number,
    private readonly audit: (event: string, data: Record<string, string | number>) => void,
  ) {}

  /** A token for exactly this repo, or an error that says what the person has to do. */
  async forRepo(repo: string): Promise<string> {
    const app = this.app(ownerOf(repo));
    if (!app) throw new NoAppError(repo);
    const key = `${app.appId}:${repo.toLowerCase()}`;
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt - TOKEN_MARGIN_MS > this.now()) return hit.token;
    const epoch = this.epoch;
    const { api } = this.upstream();
    const name = repo.split('/')[1]!;
    const headers = githubHeaders(`Bearer ${appJwt(app, this.now())}`);
    const id = await this.installation(app, repo);
    if (id === null) throw new NotInstalledError(repo, appView(app).installUrl);
    const minted = await fetch(`${api}/app/installations/${id}/access_tokens`, {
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
    this.uninstalled.delete(repo.toLowerCase());
    this.audit('github-token', { repo, app: app.appId, until: expiresAt });
    return body.token;
  }

  /** The app's installation on this repo, or null when GitHub says it has none; remembered either way. */
  async installation(app: GithubApp, repo: string, timeoutMs = 20_000): Promise<number | null> {
    const { api } = this.upstream();
    const [owner, name] = repo.split('/') as [string, string];
    const headers = githubHeaders(`Bearer ${appJwt(app, this.now())}`);
    const found = await fetch(`${api}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`, { headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (found.status === 404) {
      this.uninstalled.add(repo.toLowerCase());
      return null;
    }
    if (!found.ok) throw new Error(`GitHub did not name an installation for ${repo} (${found.status})`);
    const { id } = (await found.json()) as { id?: unknown };
    if (typeof id !== 'number') throw new Error(`GitHub did not name an installation for ${repo}`);
    this.uninstalled.delete(repo.toLowerCase());
    return id;
  }

  /** Lock, or an app changed: forget every token, and end each at GitHub (best effort). */
  async dropAll(): Promise<void> {
    this.epoch++;
    const tokens = [...this.cache.values()].map((c) => c.token);
    this.cache.clear();
    this.uninstalled.clear();
    const { api } = this.upstream();
    await Promise.allSettled(
      tokens.map((token) => fetch(`${api}/installation/token`, { method: 'DELETE', headers: githubHeaders(`Bearer ${token}`), redirect: 'error', signal: AbortSignal.timeout(5000) })),
    );
  }
}
