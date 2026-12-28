import type { CloudClient } from './client/cloud-client.js';
import { changeGithubApp, readGithubApp, type CloudGithub } from './client/github-app.js';
import { githubUnavailable, type GithubRepoState, type GithubSetup, type GithubSetupInput } from './cloud-github-setup.js';
import { ownerOf } from './github/app.js';
import { sameRepo } from './github/policy.js';
import { createGithubAppInBrowser, type ManifestOptions } from './mac-github.js';

/**
 * The Mac's side of the two GitHub steps, shared by Settings → Cloud → GitHub
 * and the agent's `set_up_cloud_github` (cloud-github-setup.ts). Safe to call
 * again at any point: what is done is read from the cloud host and from GitHub,
 * one registration runs at a time, and a page already opened is not opened
 * again unless `reopen` asks. After a restart the host's answer alone says
 * which step is next.
 */

type OpenUrl = (url: string) => unknown;
type Repo = GithubSetup['repos'][number];

const ORDER: GithubRepoState[] = ['waiting-for-app', 'needs-app', 'needs-install', 'unknown', 'ready'];
const lower = (s: string) => s.toLowerCase();

export function macGithubApp(client: () => CloudClient | null, browser: () => OpenUrl | undefined, options: Pick<ManifestOptions, 'githubApi' | 'timeoutMs'> = {}) {
  /** The registration form now in the browser. `owner` is empty for "whoever is signed in". */
  let pending: { owner: string; url: string | null } | null = null;
  let note: string | undefined;
  /** Owners whose install page this app already opened, so a retry does not stack tabs. */
  const installOpened = new Set<string>();

  /** `opened` is false when the flow ended without showing GitHub; `done` says why. */
  const begin = (owner: string, open: OpenUrl) => {
    const mine = { owner, url: null as string | null };
    pending = mine;
    note = undefined;
    let shown: (opened: boolean) => void = () => {};
    const opened = new Promise<boolean>((resolve) => (shown = resolve));
    const openUrl = (url: string) => {
      mine.url = url;
      shown(true);
      return open(url);
    };
    const done = createGithubAppInBrowser({ client: client(), ...options, ...(owner ? { owner } : {}), openUrl })
      .catch((err: Error) => ({ ok: false, message: err.message, owner: undefined }))
      .then((result) => {
        shown(false);
        if (pending !== mine) return result; // a later start replaced this one
        pending = null;
        note = result.message;
        // GitHub's redirect goes on to the install page.
        if (result.ok && result.owner) installOpened.add(lower(result.owner));
        return result;
      });
    return { done, opened };
  };

  const installNext = (r: Repo) =>
    installOpened.has(lower(r.owner))
      ? `The install page for ${r.owner} was opened. Ask the person to include ${r.repo} and press Install there, then call get_cloud_github. If the tab is gone, call set_up_cloud_github with reopen true.`
      : `Call set_up_cloud_github: it opens the page where the person installs the app for ${r.owner} on ${r.repo}.`;

  const nextFor = (state: GithubSetup['state'], repos: Repo[]): string => {
    const first = repos.find((r) => r.state === state);
    switch (state) {
      case 'ready':
        return 'Nothing to do: cloud agents can reach these repositories.';
      case 'needs-app':
        return `Call set_up_cloud_github: it opens GitHub, where the person presses Create GitHub App for ${first!.owner}.`;
      case 'needs-install':
        return installNext(first!);
      case 'waiting-for-app':
        return 'Ask the person to press Create GitHub App in the browser, then call get_cloud_github. If the tab is gone, call set_up_cloud_github with reopen true.';
      case 'unknown':
        return 'GitHub could not be asked just now. Call get_cloud_github again.';
      default:
        return 'Pass repo ("owner/name"): there is no cloud workspace yet to take it from.';
    }
  };

  const status = async ({ repo }: GithubSetupInput): Promise<GithubSetup> => {
    const c = client();
    if (!c?.role) return githubUnavailable('Your cloud host is not connected. Call again once it is.');
    if (c.hold) return githubUnavailable('Your cloud host is waiting for one of your devices. Call again shortly.');
    let view: CloudGithub | null;
    try {
      view = await readGithubApp(c, repo ? [repo] : []);
    } catch (err) {
      return githubUnavailable(`Your cloud host did not answer (${(err as Error).message}). Call again.`);
    }
    if (!view?.supported) return githubUnavailable('Your cloud host is from an older release. The person runs: sideboard cloud upgrade.');
    // The code GitHub sent back can still be on its way to the host: registering again would make a second app.
    const sending = c.state.ops.some((o) => o.op.kind === 'github-app' && 'code' in o.op.payload);
    const names = new Map<string, string>();
    for (const name of [...(repo ? [repo] : []), ...view.missing.map((g) => g.repo), ...(view.checked ?? [])]) if (!names.has(lower(name))) names.set(lower(name), name);
    const repos = [...names.values()].map((name): Repo => {
      const owner = ownerOf(name);
      const gap = view.missing.find((g) => sameRepo(g.repo, name));
      if (gap?.reason === 'no-app') {
        const waiting = sending || (pending !== null && (pending.owner === '' || lower(pending.owner) === lower(owner)));
        return { repo: name, owner, state: waiting ? 'waiting-for-app' : 'needs-app' };
      }
      if (gap) return { repo: name, owner, state: 'needs-install', ...(gap.installUrl ? { installUrl: gap.installUrl } : {}) };
      // Ready only when GitHub just said so.
      return { repo: name, owner, state: view.checked?.some((r) => sameRepo(r, name)) ? 'ready' : 'unknown' };
    });
    const asked = repo ? repos.filter((r) => sameRepo(r.repo, repo)) : repos;
    const state = ORDER.find((s) => asked.some((r) => r.state === s)) ?? (pending ? 'waiting-for-app' : 'no-repos');
    return { ok: true, state, repos, apps: view.apps.map((a) => ({ owner: a.owner, name: a.name })), next: nextFor(state, asked), ...(note ? { note } : {}) };
  };

  /** One step: open the one page the person has to approve next. */
  const setUp = async ({ repo, reopen }: GithubSetupInput): Promise<GithubSetup> => {
    const before = await status(repo ? { repo } : {});
    if (!before.ok) return before;
    const open = browser();
    if (!open) return githubUnavailable('Create the GitHub App from the desktop app.');
    // No await between this check and `begin`, so two calls cannot both start a registration.
    if (pending) {
      if (reopen && pending.url) {
        await open(pending.url);
        return { ...before, opened: 'create-app' };
      }
      return { ...before, next: `A registration for ${pending.owner || 'the signed-in account'} is open in the browser. Ask the person to finish it, then call get_cloud_github.` };
    }
    const asked = repo ? before.repos.filter((r) => sameRepo(r.repo, repo)) : before.repos;
    const app = asked.find((r) => r.state === 'needs-app');
    if (app) {
      const flow = begin(app.owner, open);
      if (!(await flow.opened)) return { ...before, note: (await flow.done).message, next: 'Fix what the note says, then call set_up_cloud_github again.' };
      const repos = before.repos.map((r): Repo => (lower(r.owner) === lower(app.owner) && r.state === 'needs-app' ? { ...r, state: 'waiting-for-app' } : r));
      return { ...before, state: 'waiting-for-app', repos, opened: 'create-app', next: nextFor('waiting-for-app', repos) };
    }
    const install = asked.find((r) => r.state === 'needs-install');
    if (install?.installUrl && (reopen || !installOpened.has(lower(install.owner)))) {
      installOpened.add(lower(install.owner));
      await open(install.installUrl);
      return { ...before, state: 'needs-install', opened: 'install-app', next: installNext(install) };
    }
    return before;
  };

  return {
    /** Settings: rechecks with GitHub, so an install finished there shows. */
    read: () => readGithubApp(client(), []),
    create: (owner?: string): Promise<{ ok: boolean; message: string }> => {
      const open = browser();
      return open ? begin(owner?.trim() ?? '', open).done : Promise.resolve({ ok: false, message: 'Create the GitHub App from the desktop app.' });
    },
    remove: (owner: string) => {
      installOpened.delete(lower(owner));
      note = undefined;
      return changeGithubApp(client(), { remove: owner });
    },
    status,
    setUp,
  };
}
