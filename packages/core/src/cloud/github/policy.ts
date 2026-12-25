/**
 * What a cloud agent may ask GitHub for (docs/system/self-hosted-cloud.md §2.5,
 * §16 S4 checks 4, 10, 11, 13, 14). Pure decisions over one request; the proxy
 * (proxy.ts) asks GitHub whatever a decision still {@link Need}s.
 *
 * The rule throughout is default deny: a write is allowed because it is named
 * here, never because it was not recognized.
 */

export type MergeMethod = 'merge' | 'squash' | 'rebase';

/** One immediate merge, as the call says it: by number (REST) or by the PR's node id (GraphQL). */
export type MergeCall = { pr: number | null; prNodeId: string | null; headSha: string; method: MergeMethod };

/** A fact only GitHub has, to be true before the request is forwarded. */
export type Need =
  /** This branch is not one that code lands on, and no open PR from it has auto-merge on. */
  | { kind: 'branch-write'; branch: string }
  /** The same, for the head branch of this PR. */
  | { kind: 'pr-head-write'; pr: number | null; prNodeId: string | null }
  /** No open PR in the repo has auto-merge on: the request could be what it was waiting for. */
  | { kind: 'no-auto-merge' };

export type Verdict = { ok: true; needs: Need[]; merge?: MergeCall } | { ok: false; reason: string };

const ALLOW: Verdict = { ok: true, needs: [] };
const refuse = (reason: string): Verdict => ({ ok: false, reason });
const needs = (...list: Need[]): Verdict => ({ ok: true, needs: list });

export const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const ZERO_RE = /^0{40}(0{24})?$/;
export const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

export function sameRepo(a: string, b: string): boolean {
  return a.toLowerCase().replace(/\.git$/, '') === b.toLowerCase().replace(/\.git$/, '');
}

// --- paths ----------------------------------------------------------------------

/**
 * The path's segments, decoded, or null when it could be read two ways (dot
 * segments, empty segments, backslashes, encoded dots or percent signs). The
 * caller forwards the same raw path it gave here.
 */
export function pathSegments(rawPath: string): string[] | null {
  if (!rawPath.startsWith('/') || rawPath.length > 4096 || !/^[\x21-\x7e]*$/.test(rawPath) || /[\\#?]|%2e|%5c|%25|%00/i.test(rawPath)) return null;
  if (rawPath === '/') return [];
  const out: string[] = [];
  for (const part of rawPath.slice(1).split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (decoded === '' || decoded.split('/').some((s) => s === '' || s === '.' || s === '..')) return null;
    out.push(decoded);
  }
  return out;
}

// --- git smart HTTP -------------------------------------------------------------

export type GitRequest = { repo: string; service: 'upload-pack' | 'receive-pack' | 'lfs'; phase: 'advertise' | 'rpc' | 'lfs' };

/** `/<owner>/<repo>(.git)/…` as git asks for it, or null for any other github.com page. */
export function gitRequest(method: string, segments: string[], query: URLSearchParams): GitRequest | null {
  if (segments.length < 3) return null;
  const repo = `${segments[0]}/${segments[1]!.replace(/\.git$/, '')}`;
  if (!REPO_RE.test(repo)) return null;
  const rest = segments.slice(2).join('/');
  if (rest === 'info/refs') {
    const service = query.get('service');
    if (method !== 'GET' || (service !== 'git-upload-pack' && service !== 'git-receive-pack') || query.getAll('service').length !== 1) return null;
    return { repo, service: service === 'git-upload-pack' ? 'upload-pack' : 'receive-pack', phase: 'advertise' };
  }
  if (rest === 'git-upload-pack' || rest === 'git-receive-pack') {
    return method === 'POST' ? { repo, service: rest === 'git-upload-pack' ? 'upload-pack' : 'receive-pack', phase: 'rpc' } : null;
  }
  if (rest.startsWith('info/lfs/')) return { repo, service: 'lfs', phase: 'lfs' };
  return null;
}

export type RefUpdate = { old: string; new: string; ref: string };

export type PushCommands =
  | { status: 'need-more' }
  | { status: 'bad'; reason: string }
  | { status: 'ok'; updates: RefUpdate[]; capabilities: string[] };

/** The command list at the head of a `git-receive-pack` request (gitprotocol-pack), up to its flush packet. */
export function parsePushCommands(buf: Buffer): PushCommands {
  const updates: RefUpdate[] = [];
  let capabilities: string[] = [];
  let at = 0;
  for (;;) {
    if (buf.length < at + 4) return { status: 'need-more' };
    const lenText = buf.toString('latin1', at, at + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(lenText)) return { status: 'bad', reason: 'not a pkt-line' };
    const len = parseInt(lenText, 16);
    if (len === 0) return { status: 'ok', updates, capabilities };
    if (len < 4) return { status: 'bad', reason: 'not a pkt-line' };
    if (buf.length < at + len) return { status: 'need-more' };
    let line = buf.toString('utf8', at + 4, at + len).replace(/\n$/, '');
    at += len;
    const nul = line.indexOf('\0');
    if (nul >= 0) {
      if (updates.length > 0) return { status: 'bad', reason: 'capabilities twice' };
      capabilities = line.slice(nul + 1).split(' ').filter(Boolean);
      line = line.slice(0, nul);
    }
    if (line.startsWith('shallow ')) continue;
    const parts = line.split(' ');
    const [old, next, ref] = parts;
    if (parts.length !== 3 || !old || !next || !ref || !SHA_RE.test(old) || !SHA_RE.test(next)) return { status: 'bad', reason: 'not a ref update (signed pushes are not carried)' };
    if (updates.length >= 100) return { status: 'bad', reason: 'more than 100 refs in one push' };
    updates.push({ old, new: next, ref });
  }
}

/** The branch a ref names, or null for tags, notes and anything that is not a plain branch. */
export function branchOfRef(ref: string): string | null {
  const m = /^refs\/heads\/(.+)$/.exec(ref);
  if (!m || /[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|^\/|\/$|\.lock$|\.$/.test(m[1]!)) return null;
  return m[1]!;
}

export function pushVerdict(updates: RefUpdate[]): Verdict {
  const list: Need[] = [];
  for (const u of updates) {
    const branch = branchOfRef(u.ref);
    if (!branch) return refuse(u.ref.startsWith('refs/tags/') ? `pushing a tag (${u.ref}) is not allowed from a cloud workspace` : `only branches can be pushed, not ${u.ref}`);
    if (ZERO_RE.test(u.old) && ZERO_RE.test(u.new)) return refuse(`empty update of ${u.ref}`);
    list.push({ kind: 'branch-write', branch });
  }
  return { ok: true, needs: list };
}

/** A receive-pack report that rejects every ref, so git prints the reason beside each. */
export function pushRejection(updates: RefUpdate[], capabilities: string[], reason: string): Buffer {
  const pkt = (data: Buffer) => Buffer.concat([Buffer.from((data.length + 4).toString(16).padStart(4, '0')), data]);
  const flush = Buffer.from('0000');
  const line = reason.replace(/[\r\n\0]+/g, ' ').slice(0, 400);
  const report = Buffer.concat([pkt(Buffer.from('unpack ok\n')), ...updates.map((u) => pkt(Buffer.from(`ng ${u.ref} ${line}\n`))), flush]);
  if (!capabilities.some((c) => c === 'side-band-64k' || c === 'side-band')) return report;
  const band = (n: number, data: Buffer) => pkt(Buffer.concat([Buffer.from([n]), data]));
  return Buffer.concat([band(2, Buffer.from(`${line}\n`)), band(1, report), flush]);
}

// --- REST -----------------------------------------------------------------------

const num = (s: string | undefined) => (s && /^[1-9][0-9]{0,9}$/.test(s) ? Number(s) : null);
const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** `PUT …/pulls/{n}/merge`: the immediate merge, which must carry GitHub's own head precondition. */
function restMerge(pr: number, body: unknown): Verdict {
  if (!isObject(body)) return refuse('a merge must say which commit it merges: send {"sha": "<head commit>"}');
  // No commit message: the card does not show it, so GitHub writes it.
  const extra = Object.keys(body).find((k) => k !== 'sha' && k !== 'merge_method');
  if (extra) return refuse(`a merge may not set ${extra}: GitHub writes the merge commit`);
  const { sha, merge_method: method = 'merge' } = body;
  if (typeof sha !== 'string' || !SHA_RE.test(sha)) return refuse('a merge must say which commit it merges: send "sha" with the PR’s head commit (gh pr merge --match-head-commit <sha>)');
  if (method !== 'merge' && method !== 'squash' && method !== 'rebase') return refuse('unknown merge_method');
  return { ok: true, needs: [], merge: { pr, prNodeId: null, headSha: sha, method } };
}

/**
 * A non-GET call under `/repos/<the workspace's repo>/`. `tail` is the path
 * after the repo, decoded.
 */
export function restWriteVerdict(method: string, tail: string[], body: unknown): Verdict {
  const [a, b, c, d, e] = tail;
  const n = tail.length;
  const b2 = isObject(body) ? body : {};
  const branchWrite = (branch: unknown) => {
    // `HEAD` and `@` mean the default branch wherever a revision is accepted.
    if (typeof branch !== 'string' || /^(head|@)$/i.test(branch) || !branchOfRef(`refs/heads/${branch}`)) return refuse('name a branch other than the default branch');
    // GitHub may read `heads/main` or `refs/heads/main` as main itself, so only a branch's name is taken.
    if (/^(refs|heads)\//i.test(branch)) return refuse(`name the branch without ${branch.slice(0, branch.indexOf('/') + 1)}`);
    return needs({ kind: 'branch-write', branch });
  };

  if (a === 'pulls') {
    if (n === 1 && method === 'POST') return ALLOW;
    const pr = num(b);
    if (pr !== null) {
      if (n === 2 && method === 'PATCH') {
        // An approval names the base it was for, and GitHub's merge cannot be held to it.
        return Object.hasOwn(b2, 'base') ? refuse('a cloud agent does not change a pull request’s base: close it and open one against the other branch') : ALLOW;
      }
      if (c === 'merge' && n === 3 && method === 'PUT') return restMerge(pr, body);
      if (c === 'update-branch' && n === 3 && method === 'PUT') return needs({ kind: 'pr-head-write', pr, prNodeId: null });
      if (c === 'requested_reviewers' && n === 3 && (method === 'POST' || method === 'DELETE')) return ALLOW;
      if (c === 'comments' && n === 3 && method === 'POST') return ALLOW;
      if (c === 'comments' && d && e === 'replies' && n === 5 && method === 'POST') return ALLOW;
      if (c === 'reviews') {
        // An approving review can be what a pending auto-merge waits for: a merge nobody signed.
        if (String(b2.event ?? '').toUpperCase() === 'APPROVE') return refuse('a cloud agent does not approve pull requests');
        if (n === 3 && method === 'POST') return ALLOW;
        if (n === 4 && num(d) !== null && method === 'PUT') return ALLOW;
        if (n === 4 && num(d) !== null && method === 'DELETE') return needs({ kind: 'no-auto-merge' });
        if (n === 5 && num(d) !== null && e === 'events' && method === 'POST') return ALLOW;
      }
    }
    if (b === 'comments' && num(c) !== null) {
      if (n === 3 && method === 'PATCH') return ALLOW;
      // Deleting one can clear what a pending auto-merge waits for.
      if (n === 3 && method === 'DELETE') return needs({ kind: 'no-auto-merge' });
      if (d === 'reactions' && ((n === 4 && method === 'POST') || (n === 5 && method === 'DELETE'))) return ALLOW;
    }
  }
  if (a === 'issues') {
    if (n === 1 && method === 'POST') return ALLOW;
    if (b === 'comments' && num(c) !== null) {
      if (n === 3 && (method === 'PATCH' || method === 'DELETE')) return ALLOW;
      if (d === 'reactions' && ((n === 4 && method === 'POST') || (n === 5 && method === 'DELETE'))) return ALLOW;
    }
    if (num(b) !== null) {
      if (n === 2 && method === 'PATCH') return ALLOW;
      if (c === 'comments' && n === 3 && method === 'POST') return ALLOW;
      if (c === 'labels' && (n === 3 || n === 4) && ['POST', 'PUT', 'DELETE'].includes(method)) return ALLOW;
      if (c === 'assignees' && n === 3 && (method === 'POST' || method === 'DELETE')) return ALLOW;
      if (c === 'reactions' && ((n === 3 && method === 'POST') || (n === 4 && method === 'DELETE'))) return ALLOW;
    }
  }
  if (a === 'comments' && num(b) !== null && n === 2 && (method === 'PATCH' || method === 'DELETE')) return ALLOW;
  if (a === 'commits' && b && c === 'comments' && n === 3 && method === 'POST') return ALLOW;
  if (a === 'labels' && ((n === 1 && method === 'POST') || (n === 2 && (method === 'PATCH' || method === 'DELETE')))) return ALLOW;
  if (a === 'git') {
    if ((b === 'blobs' || b === 'trees' || b === 'commits') && n === 2 && method === 'POST') return ALLOW;
    if (b === 'refs' && n === 2 && method === 'POST') {
      const branch = typeof b2.ref === 'string' ? branchOfRef(b2.ref) : null;
      return branch ? branchWrite(branch) : refuse('only branches can be created, not tags or other refs');
    }
    if (b === 'refs' && n > 2 && (method === 'PATCH' || method === 'DELETE')) {
      if (c !== 'heads' || n < 4) return refuse('only branches can be changed or deleted, not tags or other refs');
      return branchWrite(tail.slice(3).join('/'));
    }
  }
  if (a === 'contents' && n >= 2 && (method === 'PUT' || method === 'DELETE')) {
    // Without `branch`, GitHub writes the default branch.
    return branchWrite(b2.branch);
  }
  return refuse(`${method} ${tail.join('/').slice(0, 120) || '(the repository)'} is not something a cloud agent may do`);
}
