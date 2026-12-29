import { useEffect, useMemo, useState } from 'react';
import type { AgentDecision, Thread, Workspace } from '@sideboard-ai/core';
import { workspaceNameLabel, worktreeAnchorLabel } from '@sideboard/worktree-labels';
import { threadDisplayTitle } from '../lib/global-workspace';
import { relativeAge } from '../lib/chat-preview-model';
import { ATTENTION_LABEL, NEEDS_YOU_GROUPS, type NeedsYouChat, type NeedsYouReviewPr } from '../lib/home-board';
import { approveNeedsYouPlan, sendNeedsYouMessage, submitNeedsYouDecision } from '../lib/composer-send';
import { loadThreadDefaults } from '../lib/thread-defaults';
import { useConnectorPending } from '../lib/connector-status';
import { NeedsYouConnectors } from './AssistantsSettings';
import { ChatCloudCards } from './CloudCards';
import { NeedsYouCloud } from './NeedsYouCloud';
import { NeedsYouCloudRows, useCloudRows } from './NeedsYouCloudRows';
import { needsYouSettledEmpty, useCloudStatus, useDismissedNotices } from '../lib/cloud-status';
import { NeedsYouMcpSignIns } from './McpServersSettings';
import { useMcpSignInsNeeded } from '../lib/mcp-servers-status';
import { NeedsYouAutomations, useFailingAutomations } from './NeedsYouAutomations';
import { CloudKeyWarnings } from './CloudKeyWarnings';
import { useCloudKeyWarnings } from '../lib/cloud-key-warnings';
import { pullNeedsYouReviews, type NeedsYouReviewItem } from '../lib/needs-you-reviews';
import { NeedsYouAsk } from './NeedsYouAsk';
import { InlineMarkdown } from './InlineMarkdown';
import { MarkdownMessage } from './MarkdownMessage';
import { NeedsYouIndexItem } from './NeedsYouIndexItem';
import { CompletionVerdict } from './ProofPanel';
import { NeedsYouDoneWhen } from './NeedsYouDoneWhen';
import { needsYouKindLabel } from '../lib/attention-view';
import { NeedsYouDecision } from './NeedsYouDecision';
import { NeedsYouReviewRow } from './NeedsYouReviewRow';
import { ChatTurnImage } from './ToolImageThumbs';
import { ToolPermissionBar } from './ToolPermissionBar';
import { useChatPreview } from '../lib/chat-preview-context';

function workspaceName(path: string, workspaces: Workspace[]): string {
  return workspaces.find((w) => w.path === path)?.name || path.split('/').filter(Boolean).pop() || path;
}

/** Checkout and chat, as two different names. A placeholder branch is named after the chat, so fall back to the folder or project. */
function needsYouPlace(
  thread: Thread,
  workspaces: Workspace[],
  orchestrator = false,
): { worktree: string; chat: string; project: string } {
  // An orchestrator has no checkout: "Orchestration · <title>", like its breadcrumb.
  if (orchestrator) return { worktree: 'Orchestration', chat: threadDisplayTitle(thread), project: '' };
  const anchor = worktreeAnchorLabel([thread]);
  const chat = threadDisplayTitle(thread);
  const project = workspaceName(thread.repoPath, workspaces);
  const nick = workspaceNameLabel(thread);
  let worktree = anchor.title;
  if (worktree === chat) {
    worktree = (nick && nick !== chat ? nick : null)
      || anchor.subtitle
      || (project && project !== chat ? project : worktree);
  }
  return { worktree, chat, project };
}

/** The question, permission, or plan, apart from which checkout and chat it belongs to. */
function needsYouSubject(row: NeedsYouChat<Thread>): string {
  // "CI failing" is the row's kind already.
  if (row.source === 'ci') return '';
  const answer = row.answer;
  if (answer?.kind === 'ask') {
    if (answer.questions.length === 1) return answer.questions[0]?.question?.trim() || row.reason.trim();
    return row.reason.trim();
  }
  if (answer?.kind === 'permission') return answer.permission.title?.trim() || row.reason.trim();
  if (answer?.kind === 'plan') return row.reason.trim();
  if (answer?.kind === 'decision') return answer.decision.title.trim() || row.reason.trim();
  return row.reason.trim();
}

/** The stamped reason already says Acknowledge "Title" or Complete "Title". */
function decisionReasonEchoesTitle(reason: string, decision: AgentDecision): boolean {
  const text = reason.trim();
  const name = decision.title.trim();
  if (!text || !name) return false;
  const expected = decision.kind === 'schema' ? `Complete "${name}"` : `Acknowledge "${name}"`;
  return text === expected;
}

/** An agent's ask_user question, whose text is markdown. */
function isPlainAsk(row: NeedsYouChat<Thread>): boolean {
  return row.answer?.kind === 'ask';
}

/** Whitespace-insensitive: a stamped reason joins a multi-line question onto one line. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function reasonWorthShowing(title: string, reason: string): boolean {
  const text = oneLine(reason);
  const name = oneLine(title);
  if (!text) return false;
  if (text === name) return false;
  if (name && text === `Asked the user: ${name}`) return false;
  return true;
}

export function NeedsYouList({
  rows,
  reviews,
  reviewsReady,
  reviewsError,
  workspaces,
  onOpenThread,
  onCreatedThread,
  onRefresh,
}: {
  rows: NeedsYouChat<Thread>[];
  reviews: NeedsYouReviewItem[]; // Ready for review rows with their shared label (`needsYouReviewItems`)
  reviewsReady: boolean;
  reviewsError?: string;
  workspaces: Workspace[];
  onOpenThread: (id: string) => void;
  onCreatedThread: (thread: Thread) => void;
  onRefresh: () => void;
}) {
  const [busyUrl, setBusyUrl] = useState<string | null>(null);
  const [openError, setOpenError] = useState<{ url: string; message: string } | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const connectorPending = useConnectorPending();
  const mcpSignIns = useMcpSignInsNeeded();
  const cloud = useCloudStatus();
  const cloudRows = useCloudRows(cloud);
  /** Chats blocked on you first ("Needs you now"), then reviews ("Can wait") — Linear's Priority split. */
  const keys = useMemo(
    () => [...rows.map((row) => row.thread.id), ...reviews.map((pr) => pr.url)],
    [rows, reviews],
  );
  useEffect(() => {
    if (selectedKey && keys.includes(selectedKey)) return;
    setSelectedKey(keys[0] ?? null);
  }, [keys, selectedKey]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      const at = selectedKey ? keys.indexOf(selectedKey) : -1;
      if (event.key === 'j' || event.key === 'ArrowDown') {
        if (keys.length === 0) return;
        event.preventDefault();
        setSelectedKey(keys[Math.min(keys.length - 1, at + 1)] ?? null);
      } else if (event.key === 'k' || event.key === 'ArrowUp') {
        if (keys.length === 0) return;
        event.preventDefault();
        setSelectedKey(keys[Math.max(0, at - 1)] ?? null);
      } else if (event.key === 'Enter' && selectedKey && !target?.closest('a[href], button')) {
        event.preventDefault();
        const pr = reviews.find((r) => r.url === selectedKey);
        if (pr) void openReview(pr);
        else onOpenThread(selectedKey);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });
  const settledEmpty = needsYouSettledEmpty({ reviewsReady, reviewsError, rows: rows.length, reviews: reviews.length, connectorPending: connectorPending.length, mcpSignIns: mcpSignIns.length, automations: useFailingAutomations().length + useCloudKeyWarnings().length, cloud, cloudRows: cloudRows.rows, dismissedNotices: useDismissedNotices() });

  async function openReview(pr: NeedsYouReviewPr) {
    if (busyUrl) return;
    setOpenError(null);
    if (pr.chatId) {
      onOpenThread(pr.chatId);
      return;
    }
    setBusyUrl(pr.url);
    try {
      const defaults = await loadThreadDefaults();
      const thread = await window.sideboard.createThread({
        sourceType: 'pr',
        sourceRef: String(pr.number),
        repoPath: pr.repoPath,
        title: pr.title,
        reuseExisting: true,
        agent: defaults.agent,
        ...(defaults.agent === 'acp' && defaults.acpHarness
          ? { acpHarness: defaults.acpHarness }
          : {}),
        model: defaults.model,
        effort: defaults.effort,
        fast: defaults.fast,
        autonomy: defaults.autonomy,
      });
      onCreatedThread(thread);
      onRefresh();
    } catch (err) {
      setBusyUrl(null);
      setOpenError({
        url: pr.url,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (settledEmpty) {
    return (
      <div className="board-body is-empty">
        <div className="chat-empty">
          <div className="chat-empty-mark" aria-hidden>
            <span className="chat-empty-cube" />
          </div>
          <h3>Nothing needs you</h3>
          <p>Chats that need input or failed, automations that keep failing, and pull requests ready for your review, land here.</p>
        </div>
      </div>
    );
  }
  const checking = !reviewsReady && reviews.length === 0 && !reviewsError;
  const noReviews =
    reviewsReady && !reviewsError && reviews.length === 0 && rows.length > 0;
  const selectedRow = rows.find((row) => row.thread.id === selectedKey) ?? null;
  const selectedPr = selectedRow ? null : (reviews.find((pr) => pr.url === selectedKey) ?? null);

  return (
    <div className="board-body needs-you">
      <NeedsYouCloud status={cloud} />
      <NeedsYouCloudRows status={cloud} rows={cloudRows.rows} refresh={cloudRows.refresh} />
      <NeedsYouConnectors pending={connectorPending} />
      <NeedsYouMcpSignIns servers={mcpSignIns} />
      <NeedsYouAutomations />
      <CloudKeyWarnings />
      <div className="needs-you-inbox" hidden={reviewsReady && !reviewsError && rows.length + reviews.length === 0}>
        <nav className="needs-you-index" aria-label="Waiting on you">
          {NEEDS_YOU_GROUPS.map((group) => {
            const inGroup = rows.filter((row) => row.attention === group);
            if (inGroup.length === 0) return null;
            return (
              <div key={group} role="group" aria-label={ATTENTION_LABEL[group]}>
                <div className="needs-you-group">{ATTENTION_LABEL[group]}</div>
                {inGroup.map((row) => {
                  const place = needsYouPlace(row.thread, workspaces, row.orchestrator);
                  return (
                    <NeedsYouIndexItem
                      key={row.thread.id}
                      kind={needsYouKindLabel(row.source, row.thread.completionCheck, row.thread.cloud?.waits)}
                      tone={row.attention}
                      // The sidebar's name for the row: an orchestrator's title (never the internal
                      // workspace id), or the workspace's label.
                      title={row.orchestrator ? place.chat : worktreeAnchorLabel([row.thread]).title}
                      subtitle={needsYouSubject(row) || place.chat}
                      markdown={isPlainAsk(row)}
                      time={relativeAge(row.at, Date.now())}
                      selected={row.thread.id === selectedKey}
                      onSelect={() => setSelectedKey(row.thread.id)}
                      onOpen={() => onOpenThread(row.thread.id)}
                    />
                  );
                })}
              </div>
            );
          })}
          {reviews.length > 0 || checking || noReviews || reviewsError ? (
            <div className="needs-you-group">{ATTENTION_LABEL.ready_for_review}</div>
          ) : null}
          {reviews.map((pr) => (
            <NeedsYouIndexItem
              key={pr.url}
              kind={pr.label.word}
              tone="ready_for_review"
              title={`${pr.repoName} #${pr.number}`}
              subtitle={pr.title}
              selected={pr.url === selectedKey}
              onSelect={() => setSelectedKey(pr.url)}
              onOpen={() => void openReview(pr)}
            />
          ))}
          {reviewsError ? (
            // One line: the project list truncates (full text in the tooltip) so Retry never wraps or moves.
            <p className="needs-you-error needs-you-error-line" title={reviewsError}>
              <span className="needs-you-error-text">{reviewsError}</span>
              <button type="button" className="needs-you-retry" onClick={() => pullNeedsYouReviews(true)}>
                Retry
              </button>
            </p>
          ) : null}
          {checking ? <p className="needs-you-status">Checking GitHub…</p> : null}
          {noReviews ? <p className="needs-you-status">No pull requests waiting on your review</p> : null}
        </nav>
        <div className="needs-you-detail-pane">
          {selectedRow ? (
            <NeedsYouRow
              key={selectedRow.thread.id}
              row={selectedRow}
              workspaces={workspaces}
              onOpenThread={onOpenThread}
              onRefresh={onRefresh}
            />
          ) : selectedPr ? (
            <NeedsYouReviewRow
              key={selectedPr.url}
              pr={selectedPr}
              busy={busyUrl === selectedPr.url}
              disabled={busyUrl != null && busyUrl !== selectedPr.url}
              error={openError?.url === selectedPr.url ? openError.message : ''}
              onOpen={() => void openReview(selectedPr)}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

function needsYouAnswerKey(answer: NeedsYouChat<Thread>['answer']): string {
  if (!answer) return 'none';
  if (answer.kind === 'decision') return `decision:${answer.decision.kind}:${answer.decision.id}`;
  if (answer.kind === 'permission') return `permission:${answer.permission.id}`;
  if (answer.kind === 'ask') {
    return `ask:${answer.questions.map((q) => q.question).join('\u0001')}`;
  }
  if (answer.kind === 'plan') return 'plan';
  return answer.kind;
}

function NeedsYouRow({
  row,
  workspaces,
  onOpenThread,
  onRefresh,
}: {
  row: NeedsYouChat<Thread>;
  workspaces: Workspace[];
  onOpenThread: (id: string) => void;
  onRefresh: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const place = needsYouPlace(row.thread, workspaces, row.orchestrator);
  const worktreeName = place.worktree;
  const chatName = place.chat;
  const answer = row.answer;
  const answerKey = needsYouAnswerKey(answer);
  useEffect(() => {
    setSent(false);
    setBusy(false);
    setError('');
  }, [answerKey]);
  const subject = needsYouSubject(row);
  // One plain ask: its header and question sit outside any button, so a link in the question opens.
  const singleAsk = isPlainAsk(row) && answer?.kind === 'ask' && answer.questions.length === 1 ? answer.questions[0]! : null;
  const verdict = row.source === 'done_when' ? row.thread.completionCheck : null; // the card lists every miss
  // A cloud question's text is in the card under it (ChatCloudCards).
  const cloud = row.source === 'cloud';
  // A verdict's subject is the decision the row asks for; its misses are in the card under it.
  const showSubject = !cloud && Boolean(subject) && (verdict != null || singleAsk != null || (subject !== chatName && subject !== worktreeName));
  const open = () => onOpenThread(row.thread.id);
  const previewProps = useChatPreview().trigger(row.thread.id);
  const showReason = row.source !== 'ci' && !verdict && !cloud
    && reasonWorthShowing(showSubject ? subject : chatName, row.reason)
    && row.reason.trim() !== worktreeName
    && !(answer?.kind === 'decision' && decisionReasonEchoesTitle(row.reason, answer.decision));

  async function send(text: string) {
    if (busy || sent) return;
    setBusy(true);
    setError('');
    try {
      await sendNeedsYouMessage(row.thread.id, text);
      setSent(true);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  async function approve() {
    if (busy || sent) return;
    setBusy(true);
    setError('');
    try {
      await approveNeedsYouPlan(row.thread.id);
      setSent(true);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  async function submitDecision(fields?: Array<{ label: string; value: string }>) {
    if (busy || sent || row.answer?.kind !== 'decision') return;
    setBusy(true);
    setError('');
    try {
      await submitNeedsYouDecision(row.thread.id, row.answer.decision, fields);
      setSent(true);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  const permissionDetail =
    answer?.kind === 'permission' && answer.permission.detail && answer.permission.detail !== row.reason
      ? answer.permission.detail
      : '';
  const permissionPath =
    answer?.kind === 'permission' && answer.permission.path && !row.reason.includes(answer.permission.path)
      ? answer.permission.path
      : '';

  return (
    <article className={`board-card needs-you-card${row.attention === 'failed' ? ' is-error' : ' is-blocked'}${row.orchestrator ? ' is-orchestrator' : ''}`}>
      <div className="needs-you-kicker">
        {row.orchestrator ? <span className="needs-you-orchestrator">Orchestrator</span> : null}
        <span className={`needs-you-kind is-${row.attention}`}>{needsYouKindLabel(row.source, row.thread.completionCheck, row.thread.cloud?.waits)}</span>
        {row.source === 'cloud' && !row.thread.cloud?.here ? <span className="board-badge cloud-mark">Cloud</span> : null}
        <span className="needs-you-sep" aria-hidden>·</span>
        <span>{relativeAge(row.at, Date.now())}</span>
        <button type="button" className="needs-you-open" {...previewProps} onClick={open}>
          Open
        </button>
      </div>
      <div className="needs-you-where">
        {place.project && place.project !== worktreeName && place.project !== chatName ? (
          <>
            <span className="needs-you-project">{place.project}</span>
            <span className="needs-you-sep" aria-hidden>·</span>
          </>
        ) : null}
        <span className="needs-you-worktree" {...previewProps}>{worktreeName}</span>
        {chatName !== worktreeName ? (
          <>
            <span className="needs-you-sep" aria-hidden>·</span>
            <span className="needs-you-chat">{chatName}</span>
          </>
        ) : null}
      </div>
      {singleAsk && showSubject ? (
        <div className="needs-you-ask-subject">
          {singleAsk.header?.trim() ? (
            <div className="needs-you-question-header">
              <InlineMarkdown text={singleAsk.header} />
            </div>
          ) : null}
          <div className="needs-you-title">
            <MarkdownMessage className="md ask-md" text={subject} />
          </div>
        </div>
      ) : showSubject ? (
        <button type="button" className="board-open needs-you-title" {...previewProps} onClick={open}>
          {/* An ask's subject is the agent's question: its markdown, with links as text inside the button. */}
          {isPlainAsk(row) ? <InlineMarkdown text={subject} links="text" /> : subject}
        </button>
      ) : null}
      {showReason ? (
        <p className="needs-you-reason">
          {answer?.kind === 'ask' ? <InlineMarkdown text={row.reason} /> : row.reason}
        </p>
      ) : null}
      {/* A return that keeps failing has no card of its own: the reason is the card. */}
      {cloud && row.thread.cloud?.waits === 'return' ? <p className="needs-you-reason">{row.reason}</p> : null}
      {cloud ? <ChatCloudCards threadId={row.thread.id} fallback={row.thread.cloud?.waits === 'return' ? null : <p className="needs-you-reason">{row.reason}</p>} /> : null}
      {verdict ? <CompletionVerdict check={verdict} now={Date.now()} /> : null}
      {verdict ? <NeedsYouDoneWhen key={verdict.at} chatId={row.thread.id} at={verdict.at} onAnswered={onRefresh} /> : null}
      {/* Keeps a command's line breaks, so one command cannot pass for part of another. */}
      {permissionDetail ? <p className="needs-you-detail permission-detail">{permissionDetail}</p> : null}
      {permissionPath ? <p className="needs-you-detail">{permissionPath}</p> : null}
      <ChatTurnImage chatId={row.thread.id} refreshKey={`${row.at}:${row.thread.status}`} />
      {sent ? (
        <p className="needs-you-sent">Sent</p>
      ) : answer?.kind === 'permission' ? (
        <ToolPermissionBar
          prompt={answer.permission}
          compact
          onSettled={() => {
            setSent(true);
            onRefresh();
          }}
        />
      ) : answer?.kind === 'plan' ? (
        <div className="needs-you-actions">
          <button type="button" className="primary needs-you-approve" disabled={busy} onClick={() => void approve()}>
            Approve
          </button>
        </div>
      ) : answer?.kind === 'ask' ? (
        <NeedsYouAsk questions={answer.questions} busy={busy} onSend={(text) => void send(text)} />
      ) : answer?.kind === 'decision' ? (
        <NeedsYouDecision
          key={`${answer.decision.kind}:${answer.decision.id}`}
          decision={answer.decision}
          reason={row.reason}
          busy={busy}
          onSubmit={(fields) => void submitDecision(fields)}
        />
      ) : null}
      {error ? <p className="needs-you-error">{error}</p> : null}
    </article>
  );
}
