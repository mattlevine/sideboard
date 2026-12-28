import { basename } from 'node:path';
import { watch } from 'chokidar';
import type { OrchestratorEvent } from '../types/thread.js';
import { getOrchestrator } from '../orchestrator/orchestrator.js';
import { appDataDir, threadsDir } from '../store/paths.js';
import { isThreadRecordFile } from '../store/thread-store.js';
import { listPhoneSidebar, type PhoneChatSummary, type PhoneSidebar } from './phone-chats.js';

/** Match the desktop thread watcher so a new worktree shows up without a refresh. */
export const PHONE_BOARD_SYNC_MS = 300;

/** Choice payload, so a new option or permission id pushes even when the reason text stays. */
function pendingKey(row: PhoneChatSummary): string {
  if (row.ask) {
    return row.ask.questions
      .map(
        (question) =>
          `${question.header ?? ''}:${question.question}:${question.options
            .map((option) => `${option.label}\u0001${option.description ?? ''}`)
            .join(',')}`,
      )
      .join('|');
  }
  if (row.permission) {
    return [
      row.permission.id,
      row.permission.title,
      row.permission.detail,
      row.permission.path ?? '',
      row.permission.allowSession ? '1' : '0',
      row.permission.sessionLabel ?? '',
      row.permission.defaultToNo ? '1' : '0',
    ].join('\u0001');
  }
  if (row.plan) return row.plan.text;
  if (row.decision) {
    const fields = (row.decision.fields ?? [])
      .map((field) =>
        [
          field.name,
          field.label,
          field.type ?? '',
          field.required ? '1' : '0',
          field.value ?? '',
          (field.options ?? []).join(','),
        ].join(':'),
      )
      .join('|');
    return [
      row.decision.kind,
      row.decision.id,
      row.decision.title,
      row.decision.summary ?? '',
      row.decision.text,
      fields,
      (row.decision.omitted ?? []).join(','),
    ].join('\u0001');
  }
  return '';
}

function chatKey(row: PhoneChatSummary): string {
  return [
    row.id,
    row.title,
    row.status,
    row.agent,
    row.acpHarness ?? '',
    row.preview,
    // Attention state: a seen mark or a review request changes only this (ready for review ↔ idle).
    row.attention ?? '',
    row.needsYou ? '1' : '0',
    row.proof ? '1' : '0', // unmet Done-when: a tap opens Proof
    JSON.stringify(row.doneWhen ?? ''), // the verdict: its misses, and the `at` its actions send
    row.blockedReason ?? '',
    // Why it failed or stopped: a stop_chat reason can land on a chat already `stopped`.
    row.lastError ?? '',
    row.turnImage ?? '',
    pendingKey(row),
    // Orchestration org tree: nesting, the chain a row stands for, and the subtree badge.
    row.reportsTo ?? '',
    row.depth ?? '',
    (row.earlierIds ?? []).join(','),
    row.org ? `${row.org.workspaces}/${row.org.orchestrators}/${row.org.urgency}` : '',
    // The Lead row: its label and the role line (a Settings role edit changes only this).
    row.lead ? '1' : '0',
    row.role ?? '',
  ].join('\t');
}

/**
 * Identity of what the phone list renders. `updatedAt` is omitted so a
 * turn's bookkeeping writes do not push the whole sidebar.
 */
export function phoneBoardKey(sidebar: PhoneSidebar): string {
  const orchestration = sidebar.orchestration.map(chatKey).join('\n');
  const projects = sidebar.projects
    .map((project) => {
      const trees = project.worktrees
        .map(
          (tree) =>
            `${tree.label}\t${tree.badge?.id ?? ''}\t${(tree.tags ?? []).join(',')}\t${(tree.blockedBy ?? []).join(',')}\t${tree.chats.map(chatKey).join('\n')}`,
        )
        .join('\n');
      // `kept`: the phone saves less of such a project, and lists it as needing the Mac.
      return `${project.path}\t${project.name}\t${project.kept ? '1' : ''}\n${trees}`;
    })
    .join('\n---\n');
  const defaults = sidebar.defaults;
  const defaultsKey = defaults
    ? [
        defaults.followUp,
        [defaults.orchestration, defaults.worktree]
          .map((row) => [row.agent, row.model ?? '', row.effort, row.fast ? '1' : '0'].join('\t'))
          .join('\n'),
      ].join('\n')
    : '';
  const reviews = (sidebar.reviews ?? [])
    .map((pr) => [pr.repoPath, String(pr.number), pr.title, pr.url, pr.chatId ?? ''].join('\t'))
    .join('\n');
  const reviewsKey = `${sidebar.reviewsReady ? '1' : '0'}\t${sidebar.reviewsError ?? ''}\n${reviews}`;
  return `${orchestration}\n===\n${projects}\n===\n${defaultsKey}\n===\n${reviewsKey}\n===\n${(sidebar.cloudRetired ?? []).join(',')}`;
}

export function isPhoneBoardEvent(event: OrchestratorEvent): boolean {
  return (
    event.type === 'status_changed' ||
    event.type === 'turn_started' ||
    event.type === 'turn_finished' ||
    event.type === 'queue_changed' ||
    event.type === 'error' ||
    event.type === 'context_compacted' ||
    event.type === 'quota_failover'
  );
}

function isRunningChat(
  event: OrchestratorEvent,
): event is Extract<OrchestratorEvent, { type: 'turn_started' | 'status_changed' }> {
  if (event.type === 'turn_started') return true;
  return (
    event.type === 'status_changed' && (event.status === 'running' || event.status === 'queued')
  );
}

/** App-data files the phone list reads: workspaces, settings, and the Lead record (who the Lead is, its role). */
// chat-seen.json: seen marks (store/chat-seen.ts) move chats between ready for review and idle.
const PHONE_BOARD_DATA_FILES = new Set(['workspaces.json', 'removed-workspaces.json', 'settings.json', 'lead-agent.json', 'chat-seen.json']);

export function isPhoneBoardDataFile(path: string): boolean {
  return PHONE_BOARD_DATA_FILES.has(basename(path));
}

/** Thread records and the workspace list. Live/setup sidecars are not records. */
export function subscribePhoneBoard(notify: () => void): () => void {
  const threads = watch(threadsDir(), { ignoreInitial: true, depth: 0 });
  const onThread = (changed: string) => {
    if (!isThreadRecordFile(changed)) return;
    notify();
  };
  threads.on('add', onThread);
  threads.on('change', onThread);
  threads.on('unlink', onThread);
  threads.on('error', () => undefined);

  const data = watch(appDataDir(), { ignoreInitial: true, depth: 0 });
  const onData = (changed: string) => {
    if (isPhoneBoardDataFile(changed)) notify();
  };
  data.on('add', onData);
  data.on('change', onData);
  data.on('unlink', onData);
  data.on('error', () => undefined);

  return () => {
    void threads.close();
    void data.close();
  };
}

export function startPhoneBoardSync(opts: {
  onSidebar: (sidebar: PhoneSidebar) => void;
  /** Desktop started a turn in the chat the phone has open. */
  onRunningChat?: (chatId: string) => void;
  openChatId?: () => string | null;
  debounceMs?: number;
  subscribe?: (notify: () => void) => () => void;
  events?: (listener: (event: OrchestratorEvent) => void) => () => void;
  list?: () => PhoneSidebar;
  /**
   * Resolve the GitHub login used for review / pending pills, then push
   * again if that changes the sidebar. Also polled on `viewerLoginIntervalMs`.
   */
  refreshViewerLogin?: () => Promise<unknown>;
  viewerLoginIntervalMs?: number;
  /**
   * Poll `list_prs` queue=mine and push when those rows change.
   * Separate from the push watch, which only diffs chats that need you.
   */
  refreshReviewPrs?: () => Promise<unknown>;
  reviewPrsIntervalMs?: number;
}): () => void {
  const list = opts.list ?? listPhoneSidebar;
  const debounceMs = opts.debounceMs ?? PHONE_BOARD_SYNC_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastKey = '';
  let stopped = false;

  const push = () => {
    timer = null;
    if (stopped) return;
    let sidebar: PhoneSidebar;
    try {
      sidebar = list();
    } catch {
      return;
    }
    const key = phoneBoardKey(sidebar);
    if (key === lastKey) return;
    lastKey = key;
    opts.onSidebar(sidebar);
  };

  const schedule = () => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(push, debounceMs);
  };

  const handle = (event: OrchestratorEvent) => {
    if (isPhoneBoardEvent(event)) schedule();
    if (!isRunningChat(event)) return;
    const open = opts.openChatId?.();
    if (open && open === event.threadId) opts.onRunningChat?.(event.threadId);
  };

  const unsubscribe = (opts.subscribe ?? subscribePhoneBoard)(schedule);
  const offEvents = (opts.events ?? ((listener) => getOrchestrator().on(listener)))(handle);
  push();

  let loginTimer: ReturnType<typeof setInterval> | null = null;
  const refreshViewerLogin = opts.refreshViewerLogin;
  if (refreshViewerLogin) {
    const afterLogin = () => {
      void refreshViewerLogin().then(() => {
        if (!stopped) push();
      });
    };
    afterLogin();
    loginTimer = setInterval(afterLogin, opts.viewerLoginIntervalMs ?? 5 * 60_000);
  }

  let reviewTimer: ReturnType<typeof setInterval> | null = null;
  const refreshReviewPrs = opts.refreshReviewPrs;
  if (refreshReviewPrs) {
    const afterReviews = () => {
      void refreshReviewPrs()
        .catch(() => undefined)
        .then(() => {
          if (!stopped) push();
        });
    };
    afterReviews();
    reviewTimer = setInterval(afterReviews, opts.reviewPrsIntervalMs ?? 60_000);
  }

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    if (loginTimer) clearInterval(loginTimer);
    loginTimer = null;
    if (reviewTimer) clearInterval(reviewTimer);
    reviewTimer = null;
    unsubscribe();
    offEvents();
  };
}
