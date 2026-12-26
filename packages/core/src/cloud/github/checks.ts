import { githubHeaders } from './app.js';
import { onlyRepo, Refused } from './http.js';
import { sameRepo, type Need } from './policy.js';

/** What only GitHub knows, asked with the workspace repo's own token before anything is sent on (§2.5). */
export type RepoAccess = {
  /** GitHub's API origin. */
  api: string;
  repo: string;
  /** The branch the workspace was made on. */
  branch: string;
  token: string;
};

export type PullRequest = { number: number; title: string; state: string; merged: boolean; base: string; head: string; headRepo: string; headSha: string; autoMerge: boolean };

async function api<T>(at: RepoAccess, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${at.api}${path}`, {
    method: init.method ?? 'GET',
    headers: { ...githubHeaders(`Bearer ${at.token}`), ...(init.body ? { 'content-type': 'application/json' } : {}) },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  // Fail closed: what cannot be checked is not forwarded.
  if (!res.ok) throw new Refused(403, `GitHub did not answer a check this needs (${res.status} for ${path.split('?')[0]})`);
  return (await res.json()) as T;
}

async function query<T>(at: RepoAccess, text: string, variables: Record<string, unknown>): Promise<T> {
  const out = await api<{ data?: T; errors?: unknown[] }>(at, '/graphql', { method: 'POST', body: { query: text, variables } });
  if (!out.data || out.errors?.length) throw new Refused(403, 'GitHub did not answer a check this needs');
  return out.data;
}

export async function readPull(at: RepoAccess, which: { pr: number | null; prNodeId: string | null }): Promise<PullRequest> {
  let number = which.pr;
  if (number === null) {
    const data = await query<{ node: { number?: number; repository?: { nameWithOwner?: string } } | null }>(at, 'query($id: ID!) { node(id: $id) { ... on PullRequest { number repository { nameWithOwner } } } }', { id: which.prNodeId });
    if (!data.node?.number || !data.node.repository?.nameWithOwner) throw new Refused(403, 'that is not a pull request this workspace can see');
    if (!sameRepo(data.node.repository.nameWithOwner, at.repo)) throw onlyRepo(at.repo);
    number = data.node.number;
  }
  const p = await api<{ number?: number; title?: string; state?: string; merged?: boolean; auto_merge?: unknown; base?: { ref?: string }; head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null } }>(at, `/repos/${at.repo}/pulls/${number}`);
  if (p.number !== number || !p.base?.ref || !p.head?.ref || !p.head.sha) throw new Refused(403, 'GitHub did not describe the pull request');
  return { number, title: String(p.title ?? ''), state: String(p.state ?? ''), merged: p.merged === true, base: p.base.ref, head: p.head.ref, headRepo: p.head.repo?.full_name ?? '', headSha: p.head.sha, autoMerge: Boolean(p.auto_merge) };
}

/** Is `base` an ancestor of `head`, both of which GitHub has? False when it cannot say. */
export async function isAncestor(at: RepoAccess, base: string, head: string): Promise<boolean> {
  try {
    const out = await api<{ status?: string }>(at, `/repos/${at.repo}/compare/${base}...${head}?per_page=1`);
    return out.status === 'ahead' || out.status === 'identical';
  } catch (err) {
    if (err instanceof Refused) return false;
    throw err;
  }
}

/** A merge into a branch with a queue happens later, without a check of what was approved. */
export async function hasMergeQueue(at: RepoAccess, base: string): Promise<boolean> {
  const [owner, name] = at.repo.split('/') as [string, string];
  const out = await query<{ repository: { mergeQueue: unknown } | null }>(at, 'query($owner: String!, $name: String!, $branch: String!) { repository(owner: $owner, name: $name) { mergeQueue(branch: $branch) { id } } }', { owner, name, branch: base });
  return !out.repository || Boolean(out.repository.mergeQueue);
}

/** Why writing this branch could land code nobody approved, or null. */
async function landing(at: RepoAccess, branch: string): Promise<string | null> {
  const repo = await api<{ default_branch?: string }>(at, `/repos/${at.repo}`);
  if (!repo.default_branch) return 'GitHub did not name the default branch';
  if (branch === repo.default_branch) return `${branch} is the default branch: a cloud agent does not push, force-push or delete it. Push another branch and open a pull request`;
  const owner = at.repo.split('/')[0]!;
  const from = await api<{ number?: number; auto_merge?: unknown }[]>(at, `/repos/${at.repo}/pulls?state=open&per_page=100&head=${encodeURIComponent(`${owner}:${branch}`)}`);
  const armed = from.find((p) => p.auto_merge);
  if (armed) return `auto-merge is on for #${armed.number}, so a push here would merge without approval. Turn it off first: gh pr merge ${armed.number} --disable-auto`;
  // The workspace's own branch is the agent's to write. A PR of its own from any other branch
  // does not make that branch writable while others merge into it.
  if (branch === at.branch) return null;
  // Closed ones too: the agent can close another's PR, write the branch, and leave it to be reopened.
  const into = await api<unknown[]>(at, `/repos/${at.repo}/pulls?state=all&per_page=1&base=${encodeURIComponent(branch)}`);
  return into.length > 0 ? `pull requests merge into ${branch} (a closed one can be reopened): writing it directly would merge without approval` : null;
}

/** Why this {@link Need} does not hold, or null. */
export async function unmetNeed(at: RepoAccess, need: Need): Promise<string | null> {
  if (need.kind === 'branch-write') return landing(at, need.branch);
  if (need.kind === 'pr-head-write') {
    const pr = await readPull(at, need);
    if (!sameRepo(pr.headRepo, at.repo)) return `that pull request’s branch is in ${pr.headRepo || 'another repository'}; ${onlyRepo(at.repo).message}`;
    return landing(at, pr.head);
  }
  for (let page = 1; page <= 3; page++) {
    const open = await api<{ number?: number; auto_merge?: unknown }[]>(at, `/repos/${at.repo}/pulls?state=open&per_page=100&page=${page}`);
    const armed = open.find((p) => p.auto_merge);
    if (armed) return `auto-merge is on for #${armed.number}, and this could be what it waits for. Turn it off first: gh pr merge ${armed.number} --disable-auto`;
    if (open.length < 100) return null;
  }
  return 'too many open pull requests to check for auto-merge';
}
