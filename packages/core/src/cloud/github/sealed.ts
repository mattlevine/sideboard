/**
 * What GitHub takes from a sealed prompt automation run
 * (docs/system/cloud-automations-prompts.md): reads, and no write of any kind.
 * An allow list in front of the usual policy, which still applies to what is
 * let through. GraphQL is judged once parsed (proxy.ts): queries only.
 */
import { sameRepo, type GitRequest } from './policy.js';

export const SEALED_READS_ONLY = 'a sealed automation run only reads GitHub';

/**
 * Why this request may not go on, or null. `repo` is the workspace's own. Its
 * repository is the only one read through github.com, where a clone, a page
 * view or a download is counted where that repository's owner sees it.
 */
export function sealedRefusal(input: { method: string; host: string; segments: string[]; git: GitRequest | null; repo: string }): string | null {
  const { method, host, segments, git, repo } = input;
  const read = method === 'GET' || method === 'HEAD';
  const own = (name: string) => sameRepo(name, repo);
  const no = `${method} ${host}/${segments.join('/').slice(0, 120)}: ${SEALED_READS_ONLY}`;
  if (host === 'github.com') {
    if (git) return git.service === 'upload-pack' && own(git.repo) ? null : no;
    return read && own(`${segments[0]}/${segments[1]}`) ? null : no;
  }
  if (host === 'api.github.com') {
    if (method === 'POST' && segments.length === 1 && segments[0] === 'graphql') return null;
    if (!read) return no;
    // Another repository's release asset: its download count would go up.
    const asset = segments[0] === 'repos' && segments[3] === 'releases' && segments[4] === 'assets';
    return asset && !own(`${segments[1]}/${segments[2]}`) ? no : null;
  }
  // Raw files and archives. GitHub's other names serve more than a repository's files.
  return read && (host === 'codeload.github.com' || host.endsWith('.githubusercontent.com')) ? null : no;
}
