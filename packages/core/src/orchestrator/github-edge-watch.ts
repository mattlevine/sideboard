import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { prNonOwnerIds } from '../board/attention.js';
import { ciChecksFailed, ciChecksPending } from '../git/pr-gates.js';
import { persistPrChecksRead } from '../git/pr-checks-persist.js';
import { getPrCiChecks, listPrs } from '../git/worktree.js';
import { isThisProcessDesktopHost } from '../store/desktop-host.js';
import {
  loadAppSettings,
  resolveOrchestratorDefaults,
  resolveProjectReviewLabel,
  wakeOrchestratorOnGithubEdgesEnabled,
} from '../store/app-settings.js';
import { isCloudCoordinatorThread, isGlobalThread, isOrchestratorThread, listGlobalThreads } from '../store/global-workspace.js';
import { appDataDir } from '../store/paths.js';
import { writePrivateFile } from '../store/private-file.js';
import { listThreads, readThread } from '../store/thread-store.js';
import { connectedOrchestrator } from './orchestrator-ancestor.js';
import type { Thread } from '../types/thread.js';
import {
  GITHUB_EDGE_POLL_MS,
  acceptOpenReadyPr,
  coerceGithubEdgeSnapshot,
  commitGithubEdgeSnapshot,
  diffGithubEdges,
  emptyGithubEdgeSnapshot,
  latchedCiShas,
  formatGithubEdgePrompt,
  githubEdgeSnapshotKey,
  mergeCiLatch,
  mergeReviewLatch,
  normalizePrUrl,
  pickDesignatedOrchestratorId,
  routeGithubEdges,
  unlatchNewFailingCommits,
  type GithubEdge,
  type GithubEdgeCiRead,
  type GithubEdgeReviewLatch,
  type GithubEdgeSnapshot,
  type GithubEdgeSubject,
} from './github-edge.js';
import { resolveLeadAgent } from '../store/lead-agent.js';

export type { GithubEdgeCiRead } from './github-edge.js';

export interface GithubEdgeCiCard {
  threadId: string;
  threadTitle: string;
  worktreePath: string;
  repoPath: string;
  prUrl: string;
  prTitle: string;
  draft?: boolean;
  state?: string | null;
  /** This chat speaks for its workspace's pull request (`prNonOwnerIds`). Omitted: true. */
  owner?: boolean;
}

export interface GithubEdgeReviewRow {
  prUrl: string;
  title: string;
  draft?: boolean;
  state?: string | null;
}

export interface GithubEdgeWatchDeps {
  enabled(): boolean;
  listCiCards(): GithubEdgeCiCard[];
  /**
   * `null` means the fetch failed — keep the previous latch for that PR. With
   * `headSha`, a failure is keyed by (PR, head commit): a new failing commit
   * while CI is already red wakes again.
   */
  fetchCiFailed(card: GithubEdgeCiCard): Promise<boolean | GithubEdgeCiRead | null>;
  listRepoPaths(): string[];
  /** `null` means this repo's list failed. */
  listReviewRequested(repoPath: string): Promise<GithubEdgeReviewRow[] | null>;
  parentIdForThread(threadId: string): string | null;
  designatedId(): string | null;
  send(threadId: string, prompt: string): Promise<void>;
  startOrchestration(prompt: string): Promise<void>;
  load(): GithubEdgeSnapshot;
  save(snapshot: GithubEdgeSnapshot): void;
  now(): number;
}

export interface GithubEdgePollResult {
  fired: number;
  primed: boolean;
  skipped?: 'disabled';
}

let timer: ReturnType<typeof setInterval> | null = null;
let polling = false;
/** The first poll after this process arms the watcher only records current state. */
let needsBaseline = true;

export function githubEdgeSnapshotPath(): string {
  return join(appDataDir(), 'github-edge-watch.json');
}

export function loadGithubEdgeSnapshot(): GithubEdgeSnapshot {
  try {
    const path = githubEdgeSnapshotPath();
    if (!existsSync(path)) return emptyGithubEdgeSnapshot();
    return coerceGithubEdgeSnapshot(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return emptyGithubEdgeSnapshot();
  }
}

export function saveGithubEdgeSnapshot(snapshot: GithubEdgeSnapshot): void {
  writePrivateFile(githubEdgeSnapshotPath(), `${JSON.stringify(snapshot, null, 2)}\n`);
}

export function stopGithubEdgeWatch(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Test hook. Does not clear the on-disk snapshot. */
export function resetGithubEdgeWatchForTests(): void {
  stopGithubEdgeWatch();
  polling = false;
  needsBaseline = true;
}

/**
 * Arm the host poller. No-ops unless this process owns the desktop host and
 * Settings → Advanced → Wake orchestrator on CI / review-requested is on.
 * Safe to call often: a running timer stays, and turning the setting off stops it.
 */
export function armGithubEdgeWatch(): void {
  if (!isThisProcessDesktopHost()) return;
  if (!wakeOrchestratorOnGithubEdgesEnabled()) {
    stopGithubEdgeWatch();
    needsBaseline = true;
    return;
  }
  if (timer) return;
  const tick = () => {
    if (polling) return;
    polling = true;
    const baseline = needsBaseline;
    needsBaseline = false;
    void pollGithubEdges(realDeps(), { baseline })
      .catch(() => {
        // Keep the next tick as a baseline when this look failed entirely.
        if (baseline) needsBaseline = true;
        // The next tick retries. A failed poll does not clear latches.
      })
      .finally(() => {
        polling = false;
      });
  };
  timer = setInterval(tick, GITHUB_EDGE_POLL_MS);
  timer.unref?.();
  tick();
}

export async function pollGithubEdges(
  deps: GithubEdgeWatchDeps = realDeps(),
  opts?: { baseline?: boolean },
): Promise<GithubEdgePollResult> {
  if (!deps.enabled()) return { fired: 0, primed: false, skipped: 'disabled' };
  const loaded = deps.load();
  // A fresh arm records whatever is already true and keeps cooldown timestamps.
  const prev = opts?.baseline ? { ...loaded, primed: false } : loaded;
  const now = deps.now();
  const cards = indexCiCards(deps.listCiCards(), (threadId) => deps.parentIdForThread(threadId));
  const failing: string[] = [];
  const unknown: string[] = [];
  const pending: string[] = [];
  const observed: string[] = [];
  const failingSubjects = new Map<string, GithubEdgeSubject>();
  /** Head commit of each failing PR, when the read knew it. */
  const failingSha = new Map<string, string>();
  for (const card of cards.values()) {
    const prUrl = normalizePrUrl(card.prUrl);
    let read: boolean | GithubEdgeCiRead | null;
    try {
      read = await deps.fetchCiFailed(card);
    } catch {
      read = null;
    }
    if (read == null) {
      unknown.push(prUrl);
      continue;
    }
    observed.push(prUrl);
    if (typeof read !== 'boolean' && read.pending && !read.failed) {
      pending.push(prUrl);
      continue;
    }
    const failed = typeof read === 'boolean' ? read : read.failed;
    if (!failed) continue;
    failing.push(prUrl);
    failingSubjects.set(prUrl, subjectFromCard(card, prUrl));
    const sha = typeof read === 'boolean' ? '' : read.headSha?.trim() ?? '';
    if (sha) failingSha.set(prUrl, sha);
  }
  // Still red on a new commit: a new failure (key: PR + head SHA).
  const { newCommit, prevForDiff } = unlatchNewFailingCommits(prev, failingSha);
  // A baseline read that failed still counts as "already red" so the next
  // success does not wake. A later green read drops that latch.
  const ciUrls = mergeCiLatch(
    prev.ciFailed,
    prev.primed ? failing : [...failing, ...unknown],
    [...unknown, ...pending],
  );
  const ciFailed = ciUrls.map(
    (prUrl) => failingSubjects.get(prUrl) ?? { prUrl, title: prUrl },
  );

  const repos = [...new Set(deps.listRepoPaths().map((path) => path.trim()).filter(Boolean))].sort();
  const fetchedReviews: GithubEdgeReviewLatch[] = [];
  const reviewSubjects = new Map<string, GithubEdgeSubject>();
  const successfulRepos: string[] = [];
  for (const repoPath of repos) {
    let rows: GithubEdgeReviewRow[] | null;
    try {
      rows = await deps.listReviewRequested(repoPath);
    } catch {
      rows = null;
    }
    if (!rows) continue;
    successfulRepos.push(repoPath);
    for (const row of rows) {
      if (!acceptOpenReadyPr(row)) continue;
      const prUrl = normalizePrUrl(row.prUrl);
      if (!prUrl) continue;
      const card = cards.get(prUrl);
      fetchedReviews.push({ prUrl, repoPath });
      reviewSubjects.set(prUrl, {
        prUrl,
        title: row.title.trim() || card?.prTitle || prUrl,
        threadId: card?.threadId,
        threadTitle: card?.threadTitle,
        repoPath,
      });
    }
  }
  const seenRepos = new Set(prev.reviewReposSeen ?? []);
  const freshRepos = new Set(
    prev.primed ? successfulRepos.filter((repo) => !seenRepos.has(repo)) : [],
  );
  const reviewLatch = repos.length
    ? mergeReviewLatch(prev.reviewRequested, fetchedReviews, successfulRepos)
    : prev.reviewRequested;
  const reviewRequested = reviewLatch
    .filter((row) => !freshRepos.has(row.repoPath))
    .map(
      (row) =>
        reviewSubjects.get(row.prUrl) ?? {
          prUrl: row.prUrl,
          title: row.prUrl,
          repoPath: row.repoPath,
        },
    );
  const baseline = reviewLatch.filter((row) => freshRepos.has(row.repoPath));
  const seenCi = new Set((prev.ciSeen ?? []).map((url) => normalizePrUrl(url)).filter(Boolean));
  const freshCi = new Set(prev.primed ? observed.filter((url) => !seenCi.has(url)) : []);
  const ciForDiff = ciFailed.filter((subject) => !freshCi.has(subject.prUrl));
  const edges = diffGithubEdges({ prev: prevForDiff, ciFailed: ciForDiff, reviewRequested, now });
  const delivered = prev.primed && edges.length ? await deliverGithubEdges(edges, deps) : [];
  const freshFailing = [...freshCi].filter((url) => failing.includes(url));
  const prevForCommit =
    freshFailing.length || baseline.length
      ? {
          ...prev,
          ...(freshFailing.length
            ? {
                ciFailed: [
                  ...new Set([
                    ...prev.ciFailed.map((url) => normalizePrUrl(url)).filter(Boolean),
                    ...freshFailing,
                  ]),
                ],
              }
            : {}),
          ...(baseline.length
            ? { reviewRequested: mergeReviewLatch(prev.reviewRequested, baseline, [...freshRepos]) }
            : {}),
        }
      : prev;
  const committed = commitGithubEdgeSnapshot({
    prev: prevForCommit,
    ciFailed,
    reviewRequested: reviewLatch,
    delivered,
    now,
  });
  const watched = new Set(repos);
  const reviewReposSeen = [
    ...new Set([
      ...(prev.reviewReposSeen ?? []).filter((repo) => watched.has(repo)),
      ...successfulRepos,
    ]),
  ].sort();
  const cardUrls = new Set(cards.keys());
  const ciSeen = [
    ...new Set([
      ...(prev.ciSeen ?? []).map((url) => normalizePrUrl(url)).filter((url) => url && cardUrls.has(url)),
      ...observed,
    ]),
  ].sort();
  const ciFailedSha = latchedCiShas({ prev, committed, failingSha, newCommit, delivered });
  const next = {
    ...committed,
    ...(reviewReposSeen.length ? { reviewReposSeen } : {}),
    ...(ciSeen.length ? { ciSeen } : {}),
    ...(Object.keys(ciFailedSha).length ? { ciFailedSha } : {}),
  };
  if (githubEdgeSnapshotKey(prev) !== githubEdgeSnapshotKey(next)) deps.save(next);
  return { fired: delivered.length, primed: next.primed };
}

async function deliverGithubEdges(
  edges: GithubEdge[],
  deps: GithubEdgeWatchDeps,
): Promise<GithubEdge[]> {
  const delivered: GithubEdge[] = [];
  for (const group of routeGithubEdges(edges, (threadId) => deps.parentIdForThread(threadId), deps.designatedId())) {
    const prompt = formatGithubEdgePrompt(group.edges);
    try {
      if (group.targetId) await deps.send(group.targetId, prompt);
      else await deps.startOrchestration(prompt);
      delivered.push(...group.edges);
    } catch {
      // Leave this group unlatched so the next poll retries it.
    }
  }
  return delivered;
}

function indexCiCards(
  cards: GithubEdgeCiCard[],
  parentIdForThread: (threadId: string) => string | null,
): Map<string, GithubEdgeCiCard> {
  const byUrl = new Map<string, GithubEdgeCiCard>();
  for (const card of cards) {
    if (!acceptOpenReadyPr(card)) continue;
    const prUrl = normalizePrUrl(card.prUrl);
    if (!prUrl) continue;
    const existing = byUrl.get(prUrl);
    if (!existing) {
      byUrl.set(prUrl, card);
      continue;
    }
    // One wake per pull request: a chat with an orchestrator first, then the PR owner (not a review chat or fork).
    const existingParent = Boolean(parentIdForThread(existing.threadId));
    const nextParent = Boolean(parentIdForThread(card.threadId));
    if (nextParent !== existingParent) {
      if (nextParent) byUrl.set(prUrl, card);
      continue;
    }
    if (card.owner !== false && existing.owner === false) byUrl.set(prUrl, card);
  }
  return byUrl;
}

function subjectFromCard(card: GithubEdgeCiCard, prUrl: string): GithubEdgeSubject {
  return {
    prUrl,
    title: card.prTitle.trim() || card.threadTitle.trim() || prUrl,
    threadId: card.threadId,
    threadTitle: card.threadTitle,
    repoPath: card.repoPath,
    draft: card.draft,
    state: card.state,
  };
}

function liveWorktreeThreads(): Thread[] {
  return listThreads().filter(
    (thread) =>
      !isGlobalThread(thread) &&
      !isOrchestratorThread(thread) &&
      thread.wakeOnGithubEdges === true &&
      Boolean(thread.worktreePath?.trim()) &&
      Boolean(thread.repoPath?.trim()),
  );
}

function listCiCardsFromStore(): GithubEdgeCiCard[] {
  const cards: GithubEdgeCiCard[] = [];
  const nonOwners = prNonOwnerIds(listThreads());
  for (const thread of liveWorktreeThreads()) {
    const prUrl = thread.prUrl?.trim() ?? '';
    if (!prUrl) continue;
    cards.push({
      threadId: thread.id,
      threadTitle: thread.title?.trim() || 'Workspace',
      worktreePath: thread.worktreePath,
      repoPath: thread.repoPath,
      prUrl,
      prTitle: thread.prTitle?.trim() || thread.title?.trim() || prUrl,
      draft: thread.prIsDraft,
      state: thread.prState,
      owner: !nonOwners.has(thread.id),
    });
  }
  return cards;
}

function listLiveRepoPaths(): string[] {
  return [...new Set(liveWorktreeThreads().map((thread) => thread.repoPath.trim()).filter(Boolean))];
}

async function fetchCiFailedFromGh(card: GithubEdgeCiCard): Promise<GithubEdgeCiRead | null> {
  try {
    const checks = await getPrCiChecks(card.worktreePath, card.prUrl);
    if (!checks) return null;
    const failed = ciChecksFailed(checks);
    const pending = !failed && ciChecksPending(checks);
    // The edge still wakes from this poll's own read if a chat write fails.
    const headSha = await persistPrChecksRead({
      worktreePath: card.worktreePath,
      fallback: readThread(card.threadId),
      cwd: card.worktreePath,
      selector: card.prUrl,
      failed,
    });
    return { failed, pending, headSha };
  } catch {
    return null;
  }
}

async function listMineFromGh(repoPath: string): Promise<GithubEdgeReviewRow[] | null> {
  try {
    const reviewLabel = resolveProjectReviewLabel(loadAppSettings(), repoPath);
    const rows = await listPrs(repoPath, {
      queue: 'mine',
      limit: 30,
      strict: true,
      ...(reviewLabel ? { reviewLabel } : {}),
    });
    return rows.map((row) => ({
      prUrl: row.url,
      title: row.title,
      draft: row.isDraft,
      state: row.state,
    }));
  } catch {
    return null;
  }
}

function parentIdForThread(threadId: string): string | null {
  const thread = readThread(threadId);
  if (!thread || thread.status === 'archived') return null;
  const parent = connectedOrchestrator(thread, (id) => readThread(id));
  if (!parent || parent.status === 'archived') return null;
  return parent.id;
}

/** Unowned GitHub wakes go to the person's lead (Next 5); without one, the first live Global chat. */
function designatedOrchestratorId(): string | null {
  const lead = resolveLeadAgent();
  if (lead) return lead.id;
  return pickDesignatedOrchestratorId(
    listGlobalThreads().map((thread) => ({
      id: thread.id,
      status: thread.status,
      cloud: isCloudCoordinatorThread(thread),
    })),
  );
}

function realDeps(): GithubEdgeWatchDeps {
  return {
    enabled: () => wakeOrchestratorOnGithubEdgesEnabled(),
    listCiCards: listCiCardsFromStore,
    fetchCiFailed: fetchCiFailedFromGh,
    listRepoPaths: listLiveRepoPaths,
    listReviewRequested: listMineFromGh,
    parentIdForThread,
    designatedId: designatedOrchestratorId,
    send: async (threadId, prompt) => {
      const { getOrchestrator } = await import('./orchestrator.js');
      await getOrchestrator().send(threadId, prompt, { followUp: 'queue' });
    },
    startOrchestration: async (prompt) => {
      const { startOrchestration } = await import('./orchestrator.js');
      const defaults = resolveOrchestratorDefaults();
      await startOrchestration({
        goal: prompt,
        agent: defaults.agent,
        model: defaults.model,
        effort: defaults.effort,
        fast: defaults.fast,
        autonomy: defaults.autonomy,
      });
    },
    load: loadGithubEdgeSnapshot,
    save: saveGithubEdgeSnapshot,
    now: () => Date.now(),
  };
}
