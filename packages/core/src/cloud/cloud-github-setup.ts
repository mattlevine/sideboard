import { REPO_RE } from './github/policy.js';
import { cloudHostApproved } from './mac-state.js';

/**
 * The GitHub App steps as an agent sees them (docs/system/self-hosted-cloud.md
 * §16 S4): agent RPC `cloud.githubStatus` and `cloud.githubSetUp`, behind the
 * orchestrator's `get_cloud_github` and `set_up_cloud_github`. The desktop
 * owns the cloud client, so it registers the implementation, as with
 * `setCloudWorkspaceCreator`.
 *
 * Nothing here can hold a secret: a result has repo, owner and App names,
 * GitHub's public install link, and sentences. The one-time code, the App's
 * key and the loopback address of the registration form never reach an agent.
 * The person approves both steps on GitHub, in their browser.
 */
export type GithubRepoState = 'ready' | 'needs-app' | 'needs-install' | 'waiting-for-app' | 'unknown';

export type GithubSetup = {
  /** False when nothing can be read or done from here; `next` says why. */
  ok: boolean;
  state: GithubRepoState | 'no-repos' | 'unavailable';
  repos: { repo: string; owner: string; state: GithubRepoState; installUrl?: string }[];
  apps: { owner: string; name: string }[];
  /** One sentence: what to do now. */
  next: string;
  /** What this call opened in the person's browser. */
  opened?: 'create-app' | 'install-app';
  /** How the last registration in the browser ended. */
  note?: string;
};

export type GithubSetupInput = { repo?: string; reopen?: boolean };
export type GithubSetupApi = { status(input: GithubSetupInput): Promise<GithubSetup>; setUp(input: GithubSetupInput): Promise<GithubSetup> };

let api: GithubSetupApi | null = null;

/** The desktop registers its MacCloudAgent's GitHub steps here. */
export function setCloudGithubSetup(next: GithubSetupApi | null): void {
  api = next;
}

export const githubUnavailable = (next: string): GithubSetup => ({ ok: false, state: 'unavailable', repos: [], apps: [], next });

export async function cloudGithubSetup(action: keyof GithubSetupApi, raw: unknown): Promise<GithubSetup> {
  const { repo, reopen } = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (repo !== undefined && (typeof repo !== 'string' || !REPO_RE.test(repo))) return githubUnavailable('repo is "owner/name".');
  if (!cloudHostApproved()) return githubUnavailable('No approved cloud host on this Mac. Settings → Cloud says how to set one up.');
  if (!api) return githubUnavailable('Sideboard desktop holds the connection to your cloud host. Open it and try again.');
  return api[action]({ ...(repo ? { repo: repo as string } : {}), ...(reopen === true ? { reopen: true } : {}) });
}
