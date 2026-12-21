import { isReviewChat, prIdentity, prOwnerOf } from '../board/attention.js';
import type { PrMeta, Thread, ThreadStatus } from '../types/thread.js';

/** Normalize GitHub / gh PR state strings for comparisons. */
export function normalizePrState(state: string | null | undefined): string {
  return (state ?? '').trim().toUpperCase();
}

/** Same GitHub pull, ignoring trailing slashes or host/path noise. */
export function samePrIdentity(a?: string | null, b?: string | null): boolean {
  const left = (a ?? '').trim().replace(/\/+$/, '');
  const right = (b ?? '').trim().replace(/\/+$/, '');
  if (!left || !right) return false;
  if (left === right) return true;
  const ln = left.match(/\/pull\/(\d+)/i)?.[1];
  const rn = right.match(/\/pull\/(\d+)/i)?.[1];
  return Boolean(ln && rn && ln === rn);
}

/**
 * After merge-then-continue, the same worktree often attaches a new PR URL.
 * A Run script started for the previous PR is still watching that checkout but
 * is no longer tied to the connected PR — stop it so Start can reattach cleanly.
 * First connect (no previous URL) and same-PR lifecycle updates do not stop.
 */
export function shouldStopRunOnPrRetarget(
  previousPrUrl?: string | null,
  nextPrUrl?: string | null,
): boolean {
  const prev = (previousPrUrl ?? '').trim();
  const next = (nextPrUrl ?? '').trim();
  if (!prev || !next) return false;
  return !samePrIdentity(prev, next);
}

/**
 * Persist GraphQL meta only for the PR this worktree is on right now.
 * A fallback selector (stale persisted URL / create-from sourceRef) must not
 * overwrite a newer `prUrl` on every sibling tab.
 */
export function shouldPersistFetchedPrMeta(opts: {
  metaUrl?: string | null;
  livePrUrl?: string | null;
  headPrUrl?: string | null;
}): boolean {
  const meta = opts.metaUrl?.trim() || '';
  if (!meta) return false;
  const head = opts.headPrUrl?.trim() || '';
  if (head) return samePrIdentity(meta, head);
  const live = opts.livePrUrl?.trim() || '';
  if (live) return samePrIdentity(meta, live);
  return true;
}

function sameLoginList(a?: string[] | null, b?: string[] | null): boolean {
  const left = [...(a ?? [])].map((s) => s.trim().toLowerCase()).filter(Boolean).sort();
  const right = [...(b ?? [])].map((s) => s.trim().toLowerCase()).filter(Boolean).sort();
  return left.length === right.length && left.every((login, i) => login === right[i]);
}

/**
 * Persistable thread fields when the PR connected to a worktree changes
 * (new URL, draft→ready, merged, …). Applied to every live chat on that checkout.
 */
export function threadPrMetaPatch(
  thread: Pick<
    Thread,
    | 'prUrl'
    | 'prTitle'
    | 'prState'
    | 'prIsDraft'
    | 'prAuthorLogin'
    | 'prReviewerLogins'
    | 'prReviewDecision'
    | 'prMergeable'
    | 'prMergeStateStatus'
    | 'prIsInMergeQueue'
    | 'prLabels'
    | 'prChecksFailed'
    | 'skipAutoArchiveOnMerge'
  > &
    Partial<Pick<Thread, 'prHeadSha' | 'prOwnerThreadId'>>,
  meta: Pick<
    PrMeta,
    | 'url'
    | 'title'
    | 'state'
    | 'isDraft'
    | 'authorLogin'
    | 'reviewerLogins'
    | 'reviewDecision'
    | 'mergeable'
    | 'mergeStateStatus'
    | 'isInMergeQueue'
    | 'labels'
  > &
    Partial<Pick<PrMeta, 'headSha' | 'checksFailed'>>,
  /** The PR's owner chat (`prOwnerForSync`); omitted leaves it alone. */
  ownerId?: string | null,
): Partial<Thread> {
  const prevState = normalizePrState(thread.prState);
  const nextState = normalizePrState(meta.state);
  const patch: Partial<Thread> = {};
  if (meta.url && meta.url !== thread.prUrl) patch.prUrl = meta.url;
  if (meta.title && meta.title !== thread.prTitle) patch.prTitle = meta.title;
  if (nextState && nextState !== prevState) patch.prState = nextState;
  const nextDraft =
    Boolean(meta.isDraft) && nextState !== 'MERGED' && nextState !== 'CLOSED';
  if (nextDraft !== Boolean(thread.prIsDraft)) patch.prIsDraft = nextDraft;
  const nextAuthor = meta.authorLogin?.trim() || '';
  if (nextAuthor && nextAuthor !== (thread.prAuthorLogin ?? '').trim()) {
    patch.prAuthorLogin = nextAuthor;
  }
  const nextReviewers = meta.reviewerLogins ?? [];
  if (!sameLoginList(nextReviewers, thread.prReviewerLogins)) {
    patch.prReviewerLogins = nextReviewers;
  }
  const nextDecision = meta.reviewDecision ?? null;
  if ((thread.prReviewDecision ?? null) !== nextDecision) {
    patch.prReviewDecision = nextDecision;
  }
  const nextMergeable = meta.mergeable ?? null;
  if ((thread.prMergeable ?? null) !== nextMergeable) {
    patch.prMergeable = nextMergeable;
  }
  const nextMergeState = meta.mergeStateStatus ?? null;
  if ((thread.prMergeStateStatus ?? null) !== nextMergeState) {
    patch.prMergeStateStatus = nextMergeState;
  }
  const nextQueued = Boolean(meta.isInMergeQueue);
  if (Boolean(thread.prIsInMergeQueue) !== nextQueued) {
    patch.prIsInMergeQueue = nextQueued;
  }
  const nextLabels = meta.labels ?? [];
  if (!sameLoginList(nextLabels, thread.prLabels)) {
    patch.prLabels = nextLabels;
  }
  if (ownerId !== undefined && (ownerId ?? null) !== (thread.prOwnerThreadId ?? null)) {
    patch.prOwnerThreadId = ownerId;
  }
  // The failed flag belongs to the commit its checks were read on (`prHeadSha`).
  // Only a check result is CI evidence: the read's own `statusCheckRollup`
  // verdict when it has one. A merge state never sets it, since queued and
  // running checks read UNSTABLE (and BLOCKED) too. A new head is not failed
  // until its own checks are read.
  const nextSha = meta.headSha?.trim();
  const newHead = Boolean(nextSha && thread.prHeadSha && nextSha !== thread.prHeadSha);
  const mergeState = (nextMergeState ?? '').toUpperCase();
  const verdict = meta.checksFailed;
  if (typeof verdict === 'boolean') {
    if (verdict !== Boolean(thread.prChecksFailed)) patch.prChecksFailed = verdict;
    if (verdict && nextSha && nextSha !== (thread.prHeadSha ?? '')) patch.prHeadSha = nextSha;
  } else if ((newHead || mergeState === 'CLEAN') && thread.prChecksFailed) {
    patch.prChecksFailed = false;
  }
  if (
    thread.skipAutoArchiveOnMerge &&
    nextState &&
    nextState !== 'MERGED' &&
    nextState !== 'CLOSED'
  ) {
    patch.skipAutoArchiveOnMerge = false;
  }
  return patch;
}

type OwnerSyncThread = Pick<Thread, 'id' | 'title' | 'status' | 'createdAt' | 'prUrl'> &
  Partial<Pick<Thread, 'reviewRequestedBy' | 'prOwnerThreadId' | 'messages'>>;

/** Newest time this chat's transcript shows the PR URL (the turn that opened it), or ''. */
function mentionedAt(thread: OwnerSyncThread, url: string): string {
  const number = /\/pull\/(\d+)/.exec(url)?.[1];
  const id = prIdentity(url);
  const messages = thread.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    const parts = (m.parts ?? []).map((p) => (p.type === 'text' ? p.text : p.type === 'tool' ? (p.result ?? '') : ''));
    const text = [m.text ?? '', ...parts].join('\n');
    if (!number || !text.includes(`/pull/${number}`)) continue;
    for (const hit of text.match(/https?:\/\/\S+\/pull\/\d+/g) ?? []) {
      if (prIdentity(hit) === id) return m.ts ?? thread.createdAt;
    }
  }
  return '';
}

/**
 * Who owns a PR the sync is writing onto a checkout's chats (`prOwnerThreadId`):
 * 1. when chats on the checkout already carry this PR, its current owner
 *    ({@link prOwnerOf}: a live recorded owner, else the oldest non-review
 *    chat), never moved by a transcript;
 * 2. else the chat whose transcript most recently shows the PR's URL (its turn
 *    ran `gh pr create`), never a review chat while a non-review chat is here;
 * 3. else the chat that triggered the sync, unless it is a review chat.
 * `null` leaves the choice to {@link prOwnerOf}'s fallback. Never a chat that
 * is archived.
 */
export function prOwnerForSync(
  siblings: readonly OwnerSyncThread[],
  url: string,
  trigger: OwnerSyncThread,
): string | null {
  const id = prIdentity(url);
  if (!id) return null;
  const live = siblings.filter((t) => t.status !== 'archived');
  // Already on the checkout: its owner stays put (a live recorded owner, else
  // the oldest non-review chat). Transcripts never move it.
  const carriers = live.filter((t) => prIdentity(t.prUrl) === id);
  if (carriers.length) return prOwnerOf(carriers)?.id ?? null;
  // New here: the chat whose turn printed the URL. A review chat is never
  // inferred while a non-review chat is on the checkout.
  const workers = live.filter((t) => !isReviewChat(t));
  let best: { id: string; at: string } | null = null;
  for (const t of workers.length ? workers : live) {
    const at = mentionedAt(t, url);
    if (at && (!best || at > best.at)) best = { id: t.id, at };
  }
  if (best) return best.id;
  return trigger.status !== 'archived' && !isReviewChat(trigger) ? trigger.id : null;
}

/** Persist CI failure for sidebar list badges (CI only — not review/conflicts). */
export function threadPrChecksFailedPatch(
  thread: Pick<Thread, 'prChecksFailed'> & Partial<Pick<Thread, 'prHeadSha'>>,
  failed: boolean,
  /** The head commit those checks ran on, when known: the CI alert's key. */
  headSha?: string | null,
): Partial<Thread> {
  const patch: Partial<Thread> = {};
  if (thread.prChecksFailed !== failed) patch.prChecksFailed = failed;
  const sha = headSha?.trim();
  if (sha && sha !== (thread.prHeadSha ?? '')) patch.prHeadSha = sha;
  return patch;
}

/**
 * Conductor-style: auto-archive when a PR first becomes MERGED while the
 * workspace is still active. Skip when the user restored a merged workspace
 * (`skipAutoArchiveOnMerge`) so unarchive does not immediately re-archive.
 */
export function shouldAutoArchiveOnPrMerge(opts: {
  previousPrState: string | null | undefined;
  nextPrState: string | null | undefined;
  threadStatus: ThreadStatus;
  skipAutoArchiveOnMerge?: boolean;
  autoArchiveEnabled: boolean;
  isGlobal: boolean;
}): boolean {
  if (!opts.autoArchiveEnabled) return false;
  if (opts.isGlobal) return false;
  if (opts.skipAutoArchiveOnMerge) return false;
  if (opts.threadStatus === 'archived') return false;
  const next = normalizePrState(opts.nextPrState);
  if (next !== 'MERGED') return false;
  return normalizePrState(opts.previousPrState) !== 'MERGED';
}
