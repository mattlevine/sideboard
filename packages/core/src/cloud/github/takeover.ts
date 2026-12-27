import type { IncomingMessage } from 'node:http';
import type { GraphqlVerdict } from './graphql-policy.js';
import { json, readBody, Refused } from './http.js';
import { sameRepo, type GitRequest, type RefUpdate } from './policy.js';
import { fastForwards, packCommits, walkBudget } from './push-pack.js';

/**
 * What GitHub takes from a workspace the cloud took over from a silent Mac
 * (docs/system/self-hosted-cloud.md §25.3). The person decided it may push
 * (never forced) and open pull requests without asking; every other write
 * waits for them. This is an allow list in front of the usual policy, which
 * still applies to what is let through.
 */

export const TAKEOVER_WAITS = 'this waits for your Mac: the cloud took this workspace over while it was offline, and until it is back may only read, push without force and open pull requests';

const waits = (what: string) => `${what}: ${TAKEOVER_WAITS}`;

const LFS_BATCH = 'info/lfs/objects/batch';
/** git-lfs asks which locks a push would cross: a read sent as a POST. */
const LFS_LOCKS_VERIFY = 'info/lfs/locks/verify';

/**
 * Why this request may not go on, or null for a read and for the few writes
 * whose body is then judged: a push, `POST …/pulls`, GraphQL and an LFS batch.
 */
export function takeoverRefusal(input: { method: string; host: string; segments: string[]; git: GitRequest | null; repo: string }): string | null {
  const { method, host, segments, git, repo } = input;
  if (method === 'GET' || method === 'HEAD') return null;
  if (method === 'POST') {
    if (host === 'api.github.com') {
      if (segments.length === 1 && segments[0] === 'graphql') return null;
      if (segments.length === 4 && segments[0] === 'repos' && segments[3] === 'pulls' && sameRepo(`${segments[1]}/${segments[2]}`, repo)) return null;
    }
    if (host === 'github.com' && git) {
      if (git.service === 'upload-pack') return null;
      if (git.service === 'receive-pack' && sameRepo(git.repo, repo)) return null;
      const rest = segments.slice(2).join('/');
      if (git.service === 'lfs' && sameRepo(git.repo, repo) && (rest === LFS_BATCH || rest === LFS_LOCKS_VERIFY)) return null;
    }
  }
  return waits(`${method} ${segments.join('/').slice(0, 120)}`);
}

/**
 * An LFS batch or lock check, judged and written out again. An upload adds
 * files by their hash, as part of a push, and can replace or remove none.
 */
export async function takeoverLfsBody(req: IncomingMessage, segments: string[]): Promise<Buffer> {
  if (req.headers['content-encoding']) throw new Refused(415, 'a compressed request cannot be checked');
  const body = json(await readBody(req, 1024 * 1024));
  if (segments.slice(2).join('/') === LFS_BATCH) {
    const operation = (body as { operation?: unknown } | undefined)?.operation;
    if (operation !== 'download' && operation !== 'upload') throw new Refused(403, waits('that LFS operation'));
  }
  return body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
}

const PULL_KEYS = new Set(['title', 'head', 'head_repo', 'base', 'body', 'draft', 'maintainer_can_modify']);

/** `POST …/pulls`: it may open a pull request, not turn an existing issue into one. */
export function takeoverPullRefusal(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return waits('that request');
  const extra = Object.keys(body).find((k) => !PULL_KEYS.has(k));
  return extra ? waits(`opening a pull request with ${extra.slice(0, 40)}`) : null;
}

/**
 * Queries read. The one mutation is `createPullRequest`, which is all a plain
 * `gh pr create` sends; reviewers, labels, assignees and projects are further
 * writes that notify people or start workflows.
 */
export function takeoverGraphqlRefusal(verdict: Extract<GraphqlVerdict, { ok: true }>): string | null {
  if (!/^\s*mutation\b/.test(verdict.body.query)) return null;
  const fields = verdict.fields.filter((f) => f !== '__typename');
  return fields.length === 1 && fields[0] === 'createPullRequest' ? null : waits(`the ${fields.join(', ').slice(0, 120)} mutation`);
}

// ── Pushes ──────────────────────────────────────────────────────────────────

/**
 * The most of one push held in memory to check it: far more than an agent's own
 * commits come to, and under the 40 MiB an API body may already be.
 */
export const MAX_CHECKED_PUSH = 32 * 1024 * 1024;

const ZERO = /^0+$/;

/** Where the pack starts: after the command list's flush packet. */
function afterCommands(buf: Buffer): number {
  for (let at = 0; at + 4 <= buf.length; ) {
    const len = parseInt(buf.toString('latin1', at, at + 4), 16);
    if (!(len >= 4)) return at + 4;
    at += len;
  }
  return buf.length;
}

/**
 * Judge a taken-over workspace's push: it may only create branches and move
 * them forward. `reason` refuses it. Where a branch moves, the whole request is
 * read to see its commits, and returned as `body` to be sent on; otherwise
 * `stream` is left unread and goes on as any push does.
 */
export async function takeoverPush(input: {
  updates: RefUpdate[];
  capabilities: string[];
  /** The request, from its first byte. */
  stream: AsyncIterable<Buffer>;
  /** GitHub: is `base` an ancestor of `head`? */
  isAncestor(base: string, head: string): Promise<boolean>;
  max?: number;
}): Promise<{ reason: string } | { body?: Buffer }> {
  if (input.capabilities.includes('push-options')) return { reason: waits('push options') };
  const gone = input.updates.find((u) => ZERO.test(u.new));
  if (gone) return { reason: waits(`deleting ${gone.ref}`) };
  const moved = input.updates.filter((u) => !ZERO.test(u.old));
  if (moved.length === 0) return {};

  const max = input.max ?? MAX_CHECKED_PUSH;
  const chunks: Buffer[] = [];
  let size = 0;
  // Read to the end even when too large, so git can be told why.
  for await (const chunk of input.stream) {
    size += chunk.length;
    if (size <= max) chunks.push(chunk);
    else chunks.length = 0;
  }
  if (size > max) return { reason: waits(`a push over ${Math.floor(max / (1024 * 1024))} MB cannot be checked for a forced update (push fewer commits at a time)`) };
  const body = Buffer.concat(chunks);

  let commits: Map<string, string[]>;
  try {
    commits = await packCommits(body.subarray(afterCommands(body)), moved[0]!.old.length);
  } catch (err) {
    return { reason: waits(`the pushed commits could not be read (${(err as Error).message.slice(0, 80)}), so this may be a forced push`) };
  }
  const budget = walkBudget();
  for (const u of moved) {
    if (await fastForwards(u.old, u.new, commits, input.isAncestor, budget)) continue;
    return { reason: waits(`a forced push of ${u.ref}, or one that could not be shown not to be (merge the branch’s commits instead of rewriting them)`) };
  }
  return { body };
}
