/**
 * What GitHub takes from a sealed prompt automation run
 * (docs/system/cloud-automations-prompts.md): reads, and no write of any kind.
 * An allow list in front of the usual policy, which still applies to what is
 * let through. GraphQL is judged once parsed (proxy.ts): queries only.
 */
import { sameRepo, type GitRequest } from './policy.js';

/** Raw files and archives. GitHub's other names do more: `camo` fetches an address of the caller's choosing. */
const FILE_HOSTS = new Set(['codeload.github.com', 'raw.githubusercontent.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);

export const SEALED_READS_ONLY = 'a sealed automation run only reads GitHub';
export const TRIAL_READS_ONLY = 'a trial run only reads GitHub';

/**
 * Why this request may not go on, or null. `repo` is the workspace's own. Its
 * repository is the only one read through github.com, where a clone, a page
 * view or a download is counted where that repository's owner sees it.
 */
export function sealedRefusal(input: { method: string; host: string; segments: string[]; git: GitRequest | null; repo: string; anyRepo?: boolean; why?: string }): string | null {
  const { method, host, segments, git, repo } = input;
  const read = method === 'GET' || method === 'HEAD';
  // A trial run of an open automation writes nothing, and reads what its runs read.
  const own = (name: string) => input.anyRepo === true || sameRepo(name, repo);
  const no = `${method} ${host}/${segments.join('/').slice(0, 120)}: ${input.why ?? SEALED_READS_ONLY}`;
  if (host === 'github.com') {
    if (git) return git.service === 'upload-pack' && own(git.repo) ? null : no;
    return read && own(`${segments[0]}/${segments[1]}`) ? null : no;
  }
  if (host === 'api.github.com') {
    if (method === 'POST' && segments.length === 1 && segments[0] === 'graphql') return null;
    if (!read) return no;
    // A release asset of another repository (named, or by number): its download count would go up.
    const asset = segments.some((s) => s.toLowerCase() === 'assets');
    return asset && !(segments[0] === 'repos' && own(`${segments[1]}/${segments[2]}`)) ? no : null;
  }
  return read && FILE_HOSTS.has(host) ? null : no;
}
