import { Fragment, memo, useEffect, useState } from 'react';
import type {
  DiffScope,
  MessagePart,
  Thread,
  ThreadAttachment,
  TokenUsage,
} from '@sideboard-ai/core';
import { latestPendingPlanQuestions } from '@sideboard/plan-ask-user';
import { compactPartsForSummaryMessage } from '@sideboard/message-parts';
import { findRightPaneByRef } from '../lib/chat-open-link';
import { extractRightPaneContents, type RightPaneContent } from '../lib/right-pane';
import { AgentMessage } from './AgentMessage';
import { UserMessageText } from './user-message-text';
import { PlanQuestionsChatBrief, PlanQuestionsOrphanBrief } from './PlanQuestionsPanel';
import { ActivityMark } from './ActivityMark';
import { ThinkingIndicator } from './ThinkingIndicator';
import { ComposerAttachmentChips } from './ComposerOptionsToolbar';
import { MarkdownMessage } from './MarkdownMessage';
import { type FilePathLink } from '../lib/file-path-link';
import { openWorktreePathLink } from '../lib/reveal-worktree-path';
import { placePeerNotes } from '../lib/peer-note-lines';
import { useChatPreview } from '../lib/chat-preview-context';
import { PeerNoteLine } from './PeerNoteLine';
import { RestoreNoteLine } from './RestoreNoteLine';

/** Under the person's message when an app card's data went with it. */
function CardContextNote() {
  return <p className="msg-card-context">App card added context</p>;
}

function looksLikeAutoContinuePrompt(text: string): boolean {
  const t = text.trim();
  return (
    t.startsWith('Detached job still running:') ||
    t.startsWith('You ended the turn after promising to report later') ||
    t.startsWith('The previous agent process ended before it finished.')
  );
}

export type ChatTranscriptHandlers = {
  onSelectFile?: (
    path: string,
    opts?: {
      view?: 'edit' | 'diff';
      scope?: DiffScope;
      commitSha?: string | null;
      base?: string | null;
      startLine?: number;
      endLine?: number;
    },
  ) => void;
  onRevealDirectory?: (path: string) => void;
  attachToChat: (att: ThreadAttachment) => void;
  onOpenThreadLink?: (threadRef: string) => void;
  openRightPane: (next: RightPaneContent) => void;
  forkToTab: (throughIndex: number) => void;
  requestForkWorkspace: (throughIndex: number) => void;
};

/** Isolated from composer `prompt` so keystrokes do not rebuild markdown/tool cards. */
export const ChatTranscript = memo(function ChatTranscript({
  messages,
  compactedMessages,
  forceRevealEarlier,
  fallbackDurations,
  showPlanCard,
  showStreaming,
  lastAgentMessageIndex,
  presentedPlanSource,
  showPlanQuestions,
  pendingPlanQuestions,
  pendingTranscripts,
  pendingAttachments,
  pendingBubbleFiles = [],
  liveOutput,
  liveParts,
  liveUsage,
  turnStartedAt,
  forwardOccupancy,
  occupancyEstimated,
  threadId,
  worktreePath,
  agent,
  model,
  status,
  filePaths,
  activeArtifactId,
  canForkWorkspace,
  liveHasPresentPlan,
  handlersRef,
  peerNotes,
}: {
  messages: Thread['messages'];
  compactedMessages: Thread['messages'];
  forceRevealEarlier: boolean;
  fallbackDurations: Array<number | undefined>;
  showPlanCard: boolean;
  showStreaming: boolean;
  lastAgentMessageIndex: number;
  presentedPlanSource?: string;
  showPlanQuestions: boolean;
  pendingPlanQuestions: ReturnType<typeof latestPendingPlanQuestions>;
  pendingTranscripts: string[];
  pendingAttachments: ThreadAttachment[];
  /** Per pending bubble. When set, a queued follow-up keeps its own image. */
  pendingBubbleFiles?: ThreadAttachment[][];
  liveOutput: string;
  liveParts: MessagePart[];
  liveUsage: TokenUsage | null;
  turnStartedAt: number | undefined;
  forwardOccupancy: number | undefined;
  occupancyEstimated?: boolean;
  threadId: string;
  worktreePath: string;
  agent: Thread['agent'];
  model: Thread['model'];
  status: Thread['status'];
  filePaths: string[];
  activeArtifactId?: string;
  canForkWorkspace: boolean;
  liveHasPresentPlan: boolean;
  handlersRef: { current: ChatTranscriptHandlers };
  /** Notes from peer orchestrators, shown as system lines by time. */
  peerNotes?: Thread['peerNotes'];
}) {
  const h = handlersRef.current;
  const preview = useChatPreview();
  const notesAt = placePeerNotes(messages, peerNotes);
  const [earlierPinned, setEarlierPinned] = useState(false);
  function openArtifactLink(ref: string) {
    const panes: RightPaneContent[] = [];
    const push = (
      text: string,
      parts: MessagePart[] | undefined,
      prefix: string,
      role: string,
    ) => {
      if (role !== 'agent' && role !== 'summary') return;
      panes.push(...extractRightPaneContents(text, parts, prefix));
    };
    (compactedMessages ?? []).forEach((m, i) => {
      if (m.origin) return;
      push(m.text, m.parts, `earlier-${i}`, m.role);
    });
    messages.forEach((m, i) => {
      if (m.origin) return;
      push(m.text, m.parts, `msg-${i}`, m.role);
    });
    if (showStreaming) push(liveOutput, liveParts, 'live', 'agent');
    const match = findRightPaneByRef(panes, ref);
    if (match) h.openRightPane(match);
  }
  function openChatFile(link: FilePathLink) {
    void openWorktreePathLink({
      link,
      threadId,
      worktreePath,
      knownFilePaths: filePaths,
      onOpenFile: h.onSelectFile,
      onRevealDirectory: h.onRevealDirectory,
    });
  }
  const peerNoteProps = {
    preview,
    onOpenThread: h.onOpenThreadLink,
    onArtifactLinkClick: openArtifactLink,
    onFileReferenceClick: openChatFile,
    knownFilePaths: filePaths,
    worktreePath,
    threadId,
  };
  useEffect(() => {
    setEarlierPinned(false);
  }, [threadId]);
  const earlier = (compactedMessages ?? []).filter((m) => m.origin !== 'continue');
  const revealEarlier = earlierPinned || forceRevealEarlier;
  return (
    <>
      {earlier.length > 0 && (
        <div className="chat-earlier">
          {forceRevealEarlier && !earlierPinned ? (
            <div className="chat-earlier-toggle" role="status">
              {earlier.length} earlier message{earlier.length === 1 ? '' : 's'}
            </div>
          ) : (
            <button
              type="button"
              className="chat-earlier-toggle"
              onClick={() => setEarlierPinned((open) => !open)}
            >
              {revealEarlier
                ? 'Hide earlier messages'
                : `Show ${earlier.length} earlier message${earlier.length === 1 ? '' : 's'}`}
            </button>
          )}
          {revealEarlier &&
            earlier.map((m, i) => (m.origin === 'restore' ? <RestoreNoteLine key={`earlier-${m.ts}-${i}`} text={m.text} /> : (
              <div
                key={`earlier-${m.ts}-${i}`}
                className={`msg ${m.role === 'user' ? 'user' : 'agent'} earlier`}
                data-chat-search-key={`earlier-${i}`}
              >
                {m.role === 'user' ? (
                  <div className="msg-user-body">
                    {m.text ? (
                      <UserMessageText
                        text={m.text}
                        threadId={threadId}
                        worktreePath={worktreePath}
                        knownFilePaths={filePaths}
                        onOpenFile={h.onSelectFile}
                        onRevealDirectory={h.onRevealDirectory}
                        onThreadLinkClick={h.onOpenThreadLink}
                        onArtifactLinkClick={openArtifactLink}
                      />
                    ) : null}
                    {m.cardContext ? <CardContextNote /> : null}
                  </div>
                ) : (
                  <div className="msg-body msg-body-md" data-chat-text="">
                    <MarkdownMessage
                      text={m.text}
                      knownFilePaths={filePaths}
                      worktreePath={worktreePath}
                      threadId={threadId}
                      onFileReferenceClick={openChatFile}
                      onThreadLinkClick={h.onOpenThreadLink}
                      onArtifactLinkClick={openArtifactLink}
                    />
                  </div>
                )}
              </div>
            )))}
        </div>
      )}
      {messages.map((m, i) => {
        const notesAbove = notesAt.before.get(i)?.map((n) => (
          <PeerNoteLine key={`note-${n.id}`} note={n} {...peerNoteProps} />
        ));
        if (m.origin === 'continue') return notesAbove ? <Fragment key={`continue-${i}`}>{notesAbove}</Fragment> : null;
        if (m.origin === 'restore') {
          return (
            <Fragment key={`restore-${m.ts}-${i}`}>
              {notesAbove}
              <div data-chat-search-key={`msg-${i}`}>
                <RestoreNoteLine text={m.text} />
              </div>
            </Fragment>
          );
        }
        const fallbackDuration = fallbackDurations[i];
        const hidePlanProse =
          showPlanCard &&
          !showStreaming &&
          i === lastAgentMessageIndex &&
          m.role === 'agent' &&
          (presentedPlanSource === 'present_plan' ||
            presentedPlanSource === 'text' ||
            presentedPlanSource === 'exit_plan');
        return (
          <Fragment key={`${m.ts}-${i}`}>
            {notesAbove}
          <div
            className={`msg ${m.role === 'summary' ? 'agent' : m.role}`}
            data-chat-search-key={`msg-${i}`}
          >
            {m.role === 'agent' ? (
              <>
                <AgentMessage
                  text={m.text}
                  parts={m.parts}
                  ts={m.ts}
                  durationMs={m.durationMs ?? fallbackDuration}
                  usage={m.usage}
                  occupancyTokens={
                    !showStreaming && i === lastAgentMessageIndex
                      ? forwardOccupancy
                      : undefined
                  }
                  occupancyEstimated={
                    !showStreaming && i === lastAgentMessageIndex
                      ? occupancyEstimated
                      : undefined
                  }
                  agent={agent}
                  model={model}
                  threadId={threadId}
                  worktreePath={worktreePath}
                  knownFilePaths={filePaths}
                  onOpenFile={h.onSelectFile}
                  onRevealDirectory={h.onRevealDirectory}
                  onOpenThread={h.onOpenThreadLink}
                  onArtifactLinkClick={openArtifactLink}
                  onOpenArtifact={h.openRightPane}
                  activeArtifactId={activeArtifactId}
                  artifactIdPrefix={`msg-${i}`}
                  onFork={() => void h.forkToTab(i)}
                  onForkWorkspace={
                    canForkWorkspace ? () => h.requestForkWorkspace(i) : undefined
                  }
                  hideAnswer={hidePlanProse}
                />
                <PlanQuestionsChatBrief
                  pending={showPlanQuestions ? pendingPlanQuestions : null}
                  parts={m.parts}
                />
              </>
            ) : m.role === 'summary' ? (
              <AgentMessage
                text=""
                parts={compactPartsForSummaryMessage(m)}
                ts={m.ts}
                agent={agent}
                model={model}
                threadId={threadId}
                worktreePath={worktreePath}
                knownFilePaths={filePaths}
                onOpenFile={h.onSelectFile}
                onRevealDirectory={h.onRevealDirectory}
                onOpenThread={h.onOpenThreadLink}
                onArtifactLinkClick={openArtifactLink}
                onOpenArtifact={h.openRightPane}
                activeArtifactId={activeArtifactId}
                artifactIdPrefix={`msg-${i}`}
                hideAnswer
                toolsOnly
              />
            ) : (
              <div className="msg-user-body">
                {(m.attachments?.length ?? 0) > 0 && (
                  <ComposerAttachmentChips
                    attachments={m.attachments!}
                    className="msg-attachments"
                    expandImages
                    onOpen={h.onSelectFile}
                  />
                )}
                {m.text ? (
                  <UserMessageText
                    text={m.text}
                    threadId={threadId}
                    worktreePath={worktreePath}
                    knownFilePaths={filePaths}
                    onOpenFile={h.onSelectFile}
                    onRevealDirectory={h.onRevealDirectory}
                    onThreadLinkClick={h.onOpenThreadLink}
                    onArtifactLinkClick={openArtifactLink}
                  />
                ) : null}
                {m.cardContext ? <CardContextNote /> : null}
              </div>
            )}
          </div>
          </Fragment>
        );
      })}
      {notesAt.trailing.map((n) => (
        <PeerNoteLine key={`note-${n.id}`} note={n} {...peerNoteProps} />
      ))}
      {pendingTranscripts.map((text, i) =>
        looksLikeAutoContinuePrompt(text) ? null : (
          <div className="msg user pending" data-chat-search-key={`pending-${i}`} key={`pending-${i}`}>
            <div className="msg-user-body">
              {(() => {
                const chips =
                  pendingBubbleFiles[i] ??
                  (i === pendingTranscripts.length - 1 ? pendingAttachments : []);
                return chips.length > 0 ? (
                  <ComposerAttachmentChips
                    attachments={chips}
                    className="msg-attachments"
                    expandImages
                    onOpen={h.onSelectFile}
                  />
                ) : null;
              })()}
              <UserMessageText
                text={text}
                threadId={threadId}
                worktreePath={worktreePath}
                knownFilePaths={filePaths}
                onOpenFile={h.onSelectFile}
                onRevealDirectory={h.onRevealDirectory}
                onThreadLinkClick={h.onOpenThreadLink}
                onArtifactLinkClick={openArtifactLink}
              />
            </div>
          </div>
        ),
      )}
      {showStreaming && (
        <div
          className={`msg agent streaming${liveOutput || liveParts.length ? '' : ' waiting'}`}
          data-chat-search-key="live"
        >
          {liveOutput || liveParts.length || turnStartedAt ? (
            <AgentMessage
              text={liveOutput}
              parts={liveParts}
              streaming
              startedAt={turnStartedAt}
              usage={liveUsage ?? undefined}
              occupancyTokens={forwardOccupancy}
              occupancyEstimated={occupancyEstimated}
              agent={agent}
              model={model}
              threadId={threadId}
              worktreePath={worktreePath}
              knownFilePaths={filePaths}
              onOpenFile={h.onSelectFile}
              onRevealDirectory={h.onRevealDirectory}
              onOpenThread={h.onOpenThreadLink}
              onArtifactLinkClick={openArtifactLink}
              onOpenArtifact={h.openRightPane}
              activeArtifactId={activeArtifactId}
              artifactIdPrefix="live"
              hideAnswer={showPlanCard && liveHasPresentPlan}
              onFork={() =>
                void h.forkToTab(Math.max(0, messages.length - 1))
              }
              onForkWorkspace={
                canForkWorkspace
                  ? () => h.requestForkWorkspace(Math.max(0, messages.length - 1))
                  : undefined
              }
            />
          ) : (
            <>
              <ThinkingIndicator
                queued={status === 'queued'}
                showMark={false}
              />
              <div
                className="msg-stream-activity"
                aria-live="polite"
                aria-label={status === 'queued' ? 'Queued' : 'Generating'}
              >
                <ActivityMark
                  tone={status === 'queued' ? 'queued' : 'active'}
                  size="sm"
                />
                <span className="thinking-indicator-dots" aria-hidden>
                  <span />
                  <span />
                  <span />
                </span>
              </div>
            </>
          )}
          <PlanQuestionsChatBrief
            pending={showPlanQuestions ? pendingPlanQuestions : null}
            parts={liveParts}
          />
        </div>
      )}
      <PlanQuestionsOrphanBrief
        pending={showPlanQuestions ? pendingPlanQuestions : null}
        messages={messages}
        liveParts={liveParts}
      />
    </>
  );
});
