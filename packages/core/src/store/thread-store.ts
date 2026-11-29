import { randomUUID } from 'node:crypto';
import { normalizeWorkspaceTags } from '../git/worktree-labels.js';
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync, writeFileSync, readdirSync,
} from 'node:fs';
import { basename } from 'node:path';
import lockfile from 'proper-lockfile';
import type { RunScriptRequest, Thread, ThreadMessage, ThreadStatus } from '../types/thread.js';
import { normalizeThinkingEffort, type ThinkingEffort } from '../types/thinking-effort.js';
import { sanitizeMcpServerName } from '../agents/claude-mcp.js';
import { cursorSdkStoreDir } from '../agents/cursor-store.js';
import { threadFilePath, threadLockPath, threadsDir } from './paths.js';
import {
  applyPersonPostToAgentMessage,
  clearPersonPost,
  takePersonPost,
} from './person-post.js';
import { deleteSchedulesForThread } from './schedules.js';
import { normalizeChatFollowUps } from '../threads/chat-follow-ups.js';

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Resolve thinking effort for persisted threads.
 * Legacy threads only had `fast` (which also drove Claude `--effort low`);
 * map that to `effort: 'low'` when `effort` was never stored.
 * Accepts Conductor's `normal` as medium.
 */
export function resolveThreadEffort(
  raw: { effort?: unknown; fast?: unknown },
): ThinkingEffort {
  const fromField = normalizeThinkingEffort(raw.effort);
  if (fromField) return fromField;
  if (raw.fast) return 'low';
  return 'high';
}

function normalizeApprovedMcpServers(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const ids = [
    ...new Set(
      raw
        .map((value) => (typeof value === 'string' ? sanitizeMcpServerName(value.trim()) : ''))
        .filter(Boolean),
    ),
  ];
  return ids.length > 0 ? ids : undefined;
}

function normalizeRunScriptRequest(
  raw: Thread['runScriptRequest'] | unknown,
): RunScriptRequest | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const req = raw as RunScriptRequest;
  if (req.op !== 'start' && req.op !== 'stop') return undefined;
  if (typeof req.requestId !== 'string' || !req.requestId.trim()) return undefined;
  if (typeof req.requestedAt !== 'string' || !req.requestedAt.trim()) return undefined;
  return {
    op: req.op,
    scriptName: req.scriptName ?? null,
    requestId: req.requestId,
    requestedAt: req.requestedAt,
    claimedAt: req.claimedAt ?? null,
    fulfilledAt: req.fulfilledAt ?? null,
    error: req.error ?? null,
  };
}

function sanitizeIssueBlockedBy(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const id = String(item ?? '').trim();
    const key = id.toLowerCase();
    if (!id || seen.has(key)) continue;
    seen.add(key);
    out.push(id);
  }
  return out;
}

export function normalizeThread(raw: Thread): Thread {
  return {
    ...raw,
    model: raw.model ?? null,
    acpHarness: raw.acpHarness === 'gemini' || raw.acpHarness === 'copilot' ? raw.acpHarness : undefined,
    effort: resolveThreadEffort(raw),
    fast: Boolean(raw.fast),
    planMode: Boolean(raw.planMode),
    isolateCodexPlugins: raw.isolateCodexPlugins === true ? true : undefined,
    autonomy: raw.autonomy ?? 'default',
    approvedMcpServers: normalizeApprovedMcpServers(raw.approvedMcpServers),
    lastError: raw.lastError ?? null,
    agentPid: raw.agentPid ?? null,
    agentPidStartedAt: raw.agentPidStartedAt ?? null,
    attachments: Array.isArray(raw.attachments) ? raw.attachments : [],
    pendingTurnAttachments: Array.isArray(raw.pendingTurnAttachments)
      ? raw.pendingTurnAttachments
      : [],
    queueAttachments: Array.isArray(raw.queueAttachments) ? raw.queueAttachments : [],
    prTitle: raw.prTitle ?? null,
    prState: raw.prState ?? null,
    prIsDraft: Boolean(raw.prIsDraft),
    prReviewDecision: raw.prReviewDecision ?? null,
    prMergeable: raw.prMergeable ?? null,
    prMergeStateStatus: raw.prMergeStateStatus ?? null,
    prIsInMergeQueue: Boolean(raw.prIsInMergeQueue),
    prLabels: Array.isArray(raw.prLabels) ? raw.prLabels : [],
    prChecksFailed: typeof raw.prChecksFailed === 'boolean' ? raw.prChecksFailed : undefined,
    wakeOnGithubEdges: raw.wakeOnGithubEdges === true ? true : undefined,
    followUps: normalizeChatFollowUps(raw.followUps),
    issueBlockedBy: sanitizeIssueBlockedBy(raw.issueBlockedBy),
    skipAutoArchiveOnMerge: Boolean(raw.skipAutoArchiveOnMerge),
    cowboy: Boolean(raw.cowboy),
    stackId: raw.stackId ?? null,
    stackLayer: raw.stackLayer ?? null,
    userSetTitle: Boolean(raw.userSetTitle),
    activeRuns: Array.isArray(raw.activeRuns) ? raw.activeRuns : [],
    runScriptRequest: normalizeRunScriptRequest(raw.runScriptRequest),
    quotaResumeAt: raw.quotaResumeAt ?? null,
    quotaContinuedFromId: raw.quotaContinuedFromId ?? null,
    accountId:
      raw.accountId === null
        ? null
        : typeof raw.accountId === 'string' && raw.accountId.trim()
          ? raw.accountId.trim()
          : undefined,
    archivedAt:
      typeof raw.archivedAt === 'string' && raw.archivedAt.trim()
        ? raw.archivedAt.trim()
        : undefined,
    ephemeralAutomationId:
      typeof raw.ephemeralAutomationId === 'string' && raw.ephemeralAutomationId.trim()
        ? raw.ephemeralAutomationId.trim()
        : undefined,
    compactedMessages: Array.isArray(raw.compactedMessages)
      ? raw.compactedMessages
      : undefined,
  };
}

export function createEmptyThread(
  partial: Omit<
    Thread,
    | 'id'
    | 'createdAt'
    | 'updatedAt'
    | 'messages'
    | 'queue'
    | 'status'
    | 'devPort'
    | 'activeRuns'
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
    | 'stackId'
    | 'stackLayer'
    | 'userSetTitle'
    | 'sessionId'
    | 'sourceIsFork'
    | 'parentThreadId'
    | 'autonomy'
    | 'model'
    | 'effort'
    | 'fast'
    | 'planMode'
    | 'attachments'
  > &
    Partial<
      Pick<
        Thread,
        | 'sessionId'
        | 'sourceIsFork'
        | 'parentThreadId'
        | 'autonomy'
        | 'model'
        | 'effort'
        | 'fast'
        | 'planMode'
        | 'messages'
        | 'queue'
        | 'status'
        | 'devPort'
        | 'activeRuns'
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
        | 'cowboy'
        | 'stackId'
        | 'stackLayer'
        | 'userSetTitle'
        | 'attachments'
        | 'pendingTurnAttachments'
        | 'queueAttachments'
        | 'archivedAt'
        | 'accountId'
      >
    >,
): Thread {
  const ts = nowIso();
  return {
    id: randomUUID(),
    sessionId: partial.sessionId ?? null,
    autonomy: partial.autonomy ?? 'default',
    model: partial.model ?? null,
    effort: partial.effort ?? 'high',
    fast: partial.fast ?? false,
    planMode: partial.planMode ?? false,
    sourceIsFork: partial.sourceIsFork ?? false,
    status: partial.status ?? 'idle',
    queue: partial.queue ?? [],
    parentThreadId: partial.parentThreadId ?? null,
    devPort: partial.devPort ?? null,
    activeRuns: partial.activeRuns ?? [],
    prUrl: partial.prUrl ?? null,
    prTitle: partial.prTitle ?? null,
    prState: partial.prState ?? null,
    prIsDraft: Boolean(partial.prIsDraft),
    prAuthorLogin: partial.prAuthorLogin?.trim() || null,
    prReviewerLogins: partial.prReviewerLogins ?? [],
    prReviewDecision: partial.prReviewDecision ?? null,
    prMergeable: partial.prMergeable ?? null,
    prMergeStateStatus: partial.prMergeStateStatus ?? null,
    prIsInMergeQueue: Boolean(partial.prIsInMergeQueue),
    prLabels: partial.prLabels ?? [],
    prChecksFailed: partial.prChecksFailed,
    ...(partial.wakeOnGithubEdges === true ? { wakeOnGithubEdges: true } : {}),
    skipAutoArchiveOnMerge: partial.skipAutoArchiveOnMerge ?? false,
    cowboy: Boolean(partial.cowboy),
    stackId: partial.stackId ?? null,
    stackLayer: partial.stackLayer ?? null,
    userSetTitle: partial.userSetTitle ?? false,
    messages: partial.messages ?? [],
    attachments: partial.attachments ?? [],
    pendingTurnAttachments: partial.pendingTurnAttachments ?? [],
    queueAttachments: partial.queueAttachments ?? [],
    createdAt: ts,
    updatedAt: ts,
    archivedAt:
      typeof partial.archivedAt === 'string' && partial.archivedAt.trim()
        ? partial.archivedAt.trim()
        : undefined,
    title: partial.title,
    ...(partial.tags !== undefined ? { tags: normalizeWorkspaceTags(partial.tags) } : {}),
    sourceType: partial.sourceType,
    sourceRef: partial.sourceRef,
    branchName: partial.branchName,
    worktreePath: partial.worktreePath,
    repoPath: partial.repoPath,
    agent: partial.agent,
    ...(partial.acpHarness === 'gemini' || partial.acpHarness === 'copilot' ? { acpHarness: partial.acpHarness } : {}),
    lastError: null,
    agentPid: null,
    agentPidStartedAt: null,
    ...(partial.accountId !== undefined ? { accountId: partial.accountId } : {}),
  };
}

export async function withThreadLock<T>(
  id: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lockPath = threadLockPath(id);
  writeFileSync(lockPath, '', { flag: 'a' });
  let release: (() => Promise<void>) | undefined;
  try {
    release = await lockfile.lock(lockPath, {
      retries: { retries: 10, minTimeout: 50, maxTimeout: 200 },
      stale: 60_000,
    });
    return await fn();
  } finally {
    if (release) await release();
  }
}

type ThreadListCache = {
  dir: string;
  byId: Map<string, Thread>;
  mtimeMs: Map<string, number>;
};

let listCache: ThreadListCache | null = null;

function cacheForDir(): ThreadListCache {
  const dir = threadsDir();
  if (!listCache || listCache.dir !== dir) {
    listCache = { dir, byId: new Map(), mtimeMs: new Map() };
  }
  return listCache;
}

function fileMtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function rememberThread(thread: Thread, mtimeMs?: number): void {
  const cache = cacheForDir();
  cache.byId.set(thread.id, thread);
  if (mtimeMs != null) cache.mtimeMs.set(thread.id, mtimeMs);
}

function forgetThread(id: string): void {
  const cache = cacheForDir();
  cache.byId.delete(id);
  cache.mtimeMs.delete(id);
  selfWriteMtimes.delete(id);
}

/** Drop the in-memory thread list (other-process writes, tests, store watcher). */
export function invalidateThreadListCache(): void {
  listCache = null;
}

/** Drop one cached record so the next read hydrates from disk. */
export function invalidateThreadRecord(id: string): void {
  if (!id) return;
  forgetThread(id);
}

export function readThread(id: string): Thread | null {
  const path = threadFilePath(id);
  const mtimeMs = fileMtimeMs(path);
  if (mtimeMs == null) {
    forgetThread(id);
    return null;
  }
  const cache = cacheForDir();
  const cached = cache.byId.get(id);
  if (cached && cache.mtimeMs.get(id) === mtimeMs) return cached;
  const raw = readFileSync(path, 'utf8');
  const thread = normalizeThread(JSON.parse(raw) as Thread);
  rememberThread(thread, mtimeMs);
  return thread;
}

/** mtime of the last record *this process* wrote, per id (see `isSelfWrittenRecord`). */
const selfWriteMtimes = new Map<string, number>();

export function writeThread(thread: Thread, opts?: { touch?: boolean }): void {
  const path = threadFilePath(idPath(thread.id));
  const tmp = `${path}.${process.pid}.tmp`;
  const next = opts?.touch === false ? { ...thread } : { ...thread, updatedAt: nowIso() };
  writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  renameSync(tmp, path);
  const mtimeMs = fileMtimeMs(path) ?? Date.now();
  rememberThread(next, mtimeMs);
  selfWriteMtimes.set(thread.id, mtimeMs);
}

/**
 * True when the record on disk is still the one this process wrote last —
 * i.e. no other process (MCP stdio, CLI) has rewritten it since. The desktop
 * store watcher uses this to skip `adoptPersistedQueues` for its own writes:
 * during a turn the orchestrator rewrites the record many times a second, and
 * each one was re-listing every thread to look for foreign queues.
 */
export function isSelfWrittenRecord(id: string): boolean {
  const ours = selfWriteMtimes.get(id);
  if (ours == null) return false;
  return fileMtimeMs(threadFilePath(id)) === ours;
}

function idPath(id: string): string {
  return id;
}

/** True for `threads/<id>.json` — not live / setup-log sidecars or atomic `*.tmp` writes. */
export function isThreadRecordFile(nameOrPath: string): boolean {
  const name = basename(nameOrPath);
  // Turn-progress sidecars are `threads/<id>.live.json` and setup output is
  // `threads/<key>.setup.log.json` — both end in `.json` but are not Thread
  // records (no id / worktreePath). The setup log is rewritten every ~100ms
  // during `pnpm install`; treating it as a record fired `threads:changed`
  // (full renderer refresh) for the whole install.
  return (
    name.endsWith('.json') &&
    !name.endsWith('.live.json') &&
    !name.endsWith('.setup.log.json')
  );
}

export function listThreads(opts?: { includeArchived?: boolean }): Thread[] {
  const cache = cacheForDir();
  const files = readdirSync(threadsDir()).filter(isThreadRecordFile);
  const seen = new Set<string>();
  for (const f of files) {
    const id = f.replace(/\.json$/, '');
    if (!id) continue;
    seen.add(id);
    try {
      readThread(id);
    } catch {
      // skip unreadable records
    }
  }
  for (const id of [...cache.byId.keys()]) {
    if (!seen.has(id)) forgetThread(id);
  }
  const threads = [...cache.byId.values()].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  );

  if (opts?.includeArchived) return threads;
  return threads.filter((t) => t.status !== 'archived');
}

export function deleteThreadRecord(id: string): void {
  forgetThread(id);
  const path = threadFilePath(id);
  if (existsSync(path)) unlinkSync(path);
  try {
    if (existsSync(threadLockPath(id))) unlinkSync(threadLockPath(id));
  } catch {
    // ignore
  }
  try {
    rmSync(cursorSdkStoreDir(id), { recursive: true, force: true });
  } catch {
    // Catalog may not exist.
  }
  deleteSchedulesForThread(id);
}

export function updateThread(
  id: string,
  patch: Partial<Thread>,
): Thread {
  const current = readThread(id);
  if (!current) throw new Error(`Thread not found: ${id}`);
  const next: Thread = { ...current, ...patch, id: current.id, updatedAt: nowIso() };
  if (next.status === 'archived') {
    next.archivedAt =
      (typeof next.archivedAt === 'string' && next.archivedAt.trim()) ||
      current.archivedAt ||
      nowIso();
  } else {
    delete next.archivedAt;
  }
  if (!next.ephemeralAutomationId?.trim()) delete next.ephemeralAutomationId;
  writeThread(next);
  if (patch.status === 'archived' && current.status !== 'archived') deleteSchedulesForThread(current.id);
  return next;
}

export function appendMessage(
  id: string,
  message: ThreadMessage,
): Thread {
  const current = readThread(id);
  if (!current) throw new Error(`Thread not found: ${id}`);
  // New user turn discards a leftover person post from a prior unfinished turn.
  if (message.role === 'user') clearPersonPost(id);
  let nextMessage = message;
  // Finished agent turns carry durationMs. Prefer post_to_person as message.text
  // so phone / get_turn_result / Slack / Brightsy show that reply; parts keep the session.
  if (message.role === 'agent' && message.durationMs != null) {
    nextMessage = applyPersonPostToAgentMessage(message, takePersonPost(id));
  }
  return updateThread(id, { messages: [...current.messages, nextMessage] });
}

export function setStatus(id: string, status: ThreadStatus, lastError?: string | null): Thread {
  return updateThread(id, { status, lastError: lastError ?? null });
}

export function findThreadByRef(ref: string): Thread | null {
  const all = listThreads({ includeArchived: true });
  return (
    all.find(
      (t) =>
        t.id === ref ||
        t.id.startsWith(ref) ||
        t.branchName === ref ||
        t.title === ref,
    ) ?? null
  );
}
