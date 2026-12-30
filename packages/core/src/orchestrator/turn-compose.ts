import { attachmentBlock } from '../composer/attachment-block.js';
import { CLOUD_ALSO_PREFIX, CLOUD_TEXT_PREFIX, formatInjectedNoticesForTurn, pendingInjectedNotices } from '../threads/injected-notices.js';
import { withTimeout } from '../agents/turn-trace.js';
import { turnOpening } from '../agents/turn-meter.js';
import { getAdapter } from '../agents/index.js';
import { resolveGithubRepoSlug, resolveOriginRemote } from '../git/worktree.js';
import { expandCanonicalGitRequest } from '../git/agent-git-actions.js';
import { heldFilesReminder } from '../git/held-files.js';
import { ensureContextIgnored } from '../git/worktree-exclude.js';
import { listRunScripts } from '../hook/conductor.js';
import { annotateDevAccessRuns } from '../hook/dev-preview.js';
import type { OrchestratorEvent, Thread, ThreadAttachment } from '../types/thread.js';
import { readThread, updateThread } from '../store/thread-store.js';
import { cardContextForTurn } from '../mcp-ui/model-context.js';
import { threadsSharingWorktree } from '../threads/chat-tabs.js';
import { mergeWorktreeActiveRuns } from '../threads/worktree-runtime.js';
import { expandComposerPrompt } from '../composer/expand.js';
import { openSteerTurnAttachments, promptAfterJoinedSteer } from './enqueue-thread-send.js';
import { buildSessionSeed } from '../composer/context-compact.js';
import { formatArtifactDirective, formatIssueToolsDirective, formatIssueToolsReminder, formatLongRunningDirective, formatLongRunningReminder, formatPrGateDirective, formatRenameBranchDirective, formatUiReminder, connectedOrchestratorTurnReminder, claudeSubagentTurnReminder, formatWorktreeDirective, formatWorktreeReminder, issueTicketFromThread, mentionsPrGoal } from '../agents/instructions.js';
import { formatReviewWriteGateDirective, formatReviewWriteGateReminder, isReviewWriteGatedThread } from '../review/review-write-gate.js';
import { formatOptionalServicesDirectiveForTurn, formatOptionalServicesReminderForTurn } from '../integrations/optional-services.js';
import { formatViewerContextDirective, formatViewerContextReminder, isAbleTimeConnected, isLinearConnected, loadAppSettings, resolveEffectiveIssueSource, resolveViewerProfileForRepo } from '../store/app-settings.js';
import { formatEnvDirective, formatEnvReminder, projectNameForRepoPath } from '../store/env-vars.js';
import { loadWorkspaceSettings } from '../hook/settings.js';
import { type Workspace } from '../store/workspaces.js';
import { isGlobalThread, isOrchestratorThread } from '../store/global-workspace.js';
import { peekOrchestratorTurnInbox } from './sync-digest.js';
import { pruneWakeForDigest } from './wake-drain.js';
import { coordinatorSystemPrompt, coordinatorTurnReminderFor, enrichWorkspacesWithGithub, ensureGlobalCoordinatorCwd, SLACK_REPLY_FORMATTING } from './coordinator-prompt.js';
import type { ChildTurnWakes } from './child-turn-wake.js';
import type { OpenSteerDraft } from './enqueue-thread-send.js';

/** What composing a turn needs from the orchestrator. */
export type ComposeDeps = {
  requireThread(ref: string): Thread;
  getThread(ref: string): Thread | null;
  listWorkspaces(): Workspace[];
  emit(event: OrchestratorEvent): void;
  openSteerPrompt: Map<string, OpenSteerDraft>;
  childWakes: Pick<ChildTurnWakes, 'turnStarted'>;
};

export type TurnRequest = {
  threadId: string;
  /** The person's text, as shown in the chat. */
  promptText: string;
  turnAttachments: ThreadAttachment[];
  /** A continue the runner sends itself: no attachments, no first-prompt work. */
  autoContinue: boolean;
};

/** What one turn sends the agent. */
export type ComposedTurn = {
  /** The record to launch with, its session resolved. */
  thread: Thread;
  cachedPrefix: string;
  systemPrompt: string | undefined;
  /** Called just before the spawn: a steer joined since composing is included. */
  promptForAgent(): string;
  /** The prefix of a retry that starts a fresh session, seeded from `thread`'s history. */
  retryPrefix(thread: Thread): string;
  peerNotes: { deliver(): void } | null;
};

/**
 * A local chat's turn: the checkout's playbooks, reminders, @files and origin.
 * A cloud workspace composes with {@link composeIsolatedTurn} instead, which
 * reads nothing from the checkout.
 */
export async function composeLocalTurn(deps: ComposeDeps, turn: TurnRequest): Promise<ComposedTurn> {
  const { threadId, promptText, turnAttachments, autoContinue } = turn;
    let thread = deps.requireThread(threadId);
    // Git-button phrases and PR-goal detection must see the raw user text.
    // Composer expansion appends attachments / @files / skills and would
    // both miss exact phrases and false-trigger on skill/file mentions of CI.
    const turnOrigin = thread.worktreePath?.trim() ? await resolveOriginRemote(thread.worktreePath).catch(() => null) : null;
    const gitPrompt = expandCanonicalGitRequest(promptText, {
      forge: turnOrigin?.forge,
      worktreePath: thread.worktreePath,
    });
    const expandedAttachments = openSteerTurnAttachments(deps.openSteerPrompt.get(threadId), turnAttachments, autoContinue);
    const { agentPrompt: expandedPrompt } = expandComposerPrompt(
      thread.worktreePath,
      gitPrompt,
      {
        attachments: expandedAttachments,
      },
    );
    // Re-assert on every turn (incl. Claude --resume, which drops cachedPrefix).
    // Sideboard plan mode stays on until the user toggles it off / Implement.
    // Orchestrators get a short identity reminder the same way — resume strips
    // the full playbook from cachedPrefix.
    const slackInbound = /^(Slack DM|Slack @mention)(?:\n|$)/.test(
      expandedPrompt.trim(),
    );
    // Peer notes ride on this reminder; they never start a turn themselves. They are
    // marked delivered once the agent process exists, so a failed spawn keeps them.
    const peerNotes = peekOrchestratorTurnInbox(thread, (delivered) => {
      deps.childWakes.turnStarted(threadId, delivered);
      void pruneWakeForDigest(threadId, delivered, (e) => deps.emit(e)).catch(() => undefined);
    });
    const orchestrationReminder = isOrchestratorThread(thread)
      ? [
          coordinatorTurnReminderFor(thread, (id) => deps.getThread(id), peerNotes?.block),
          slackInbound
            ? [
                'This turn is a Slack DM or @mention. Your reply is posted back in Slack — keep it concise. Sideboard signs it with this Mac\'s destination name; do not prefix the name yourself. Do not end the turn by saying you will get back to them. If a child is still running, loop wait_for_turn until stillRunning is false, then reply with the outcome. If the agents are already idle, read get_turn_result and reply now. Ending the turn does not send a later Slack message.',
                SLACK_REPLY_FORMATTING,
              ].join('\n')
            : null,
        ]
          .filter(Boolean)
          .join('\n')
      : null;
    const worktreeActiveRuns =
      !isOrchestratorThread(thread) &&
      thread.worktreePath
        ? annotateDevAccessRuns(
            mergeWorktreeActiveRuns(threadsSharingWorktree(thread.worktreePath))
              .activeRuns,
            listRunScripts(thread.worktreePath, thread.repoPath),
            thread.worktreePath,
          )
        : [];
    // Re-assert on every turn (incl. CLI --resume, which drops cachedPrefix).
    const artifactReminder = formatUiReminder();
    const longRunningReminder =
      !isOrchestratorThread(thread)
        ? formatLongRunningReminder({ activeRuns: worktreeActiveRuns })
        : null;
    const worktreeReminder =
      !isOrchestratorThread(thread)
        ? formatWorktreeReminder()
        : null;
    const optionalServicesReminder =
      !isOrchestratorThread(thread)
        ? await formatOptionalServicesReminderForTurn(loadAppSettings().integrations)
        : null;
    const issueTicket = issueTicketFromThread(thread, resolveEffectiveIssueSource());
    const issueToolsReminder =
      !isOrchestratorThread(thread)
        ? formatIssueToolsReminder({
            linear: isLinearConnected(),
            abletime: isAbleTimeConnected(),
            github: true,
            ticketId: issueTicket?.id,
            ticketProvider: issueTicket?.provider,
          })
        : null;
    const viewerContextReminder =
      !isOrchestratorThread(thread)
        ? `${formatViewerContextReminder()}\n\n${formatEnvReminder(projectNameForRepoPath(thread.repoPath || thread.worktreePath))}`
        : null;
    // A worktree made by an older build gets the `.context/` ignore before its agent commits anything.
    if (!isOrchestratorThread(thread) && thread.worktreePath) await ensureContextIgnored(thread.worktreePath);
    const heldReminder = isOrchestratorThread(thread) || !thread.worktreePath ? null : await heldFilesReminder(thread.worktreePath);
    const reviewWriteGateReminder =
      !isOrchestratorThread(thread) &&
      isReviewWriteGatedThread(
        thread,
        thread.worktreePath ? threadsSharingWorktree(thread.worktreePath) : [],
      )
        ? formatReviewWriteGateReminder()
        : null;
    const injectedNoticeContext = formatInjectedNoticesForTurn(
      pendingInjectedNotices(thread.messages),
    );
    // Standing reminders restate fresh-session directives via systemPrompt (Claude appends; others prepend on resume).
    const turnReminders =
      [
        worktreeReminder, claudeSubagentTurnReminder(thread),
        connectedOrchestratorTurnReminder(thread, (id) => readThread(id)),
        optionalServicesReminder,
        issueToolsReminder,
        reviewWriteGateReminder,
        heldReminder,
        viewerContextReminder,
        artifactReminder,
        longRunningReminder,
      ]
        .filter(Boolean)
        .join('\n\n') || undefined;
    // Goal-scoped playbook only when this request names one (CI, a review score, until checks pass).
    const prGateDirective =
      !isOrchestratorThread(thread) &&
      mentionsPrGoal(promptText)
        ? formatPrGateDirective()
        : null;
    const agentPrompt = [
      turnOpening(thread), // meter + plan mode, for every harness
      orchestrationReminder,
      prGateDirective,
      injectedNoticeContext, cardContextForTurn(threadId),
      expandedPrompt,
    ]
      .filter(Boolean)
      .join('\n\n');
    // Re-resolve session before turn
    const adapter = getAdapter(thread.agent);
    const resolved = await adapter.resolveSessionId(thread.worktreePath, thread.sessionId);
    if (resolved !== thread.sessionId) {
      updateThread(threadId, { sessionId: resolved });
    }

    const fresh = deps.requireThread(threadId);
    if (!fresh.worktreePath?.trim()) {
      throw new Error(
        `Thread ${threadId} has no worktreePath — refusing to start an agent outside an isolated worktree`,
      );
    }
    // Local agents need the worktree isolation rule on every turn (incl. resume).
    const isOrchestration = isOrchestratorThread(fresh);
    const { autoRenameBranchEnabled, getGithubGitAuthMode, gitBranchPrefixSetting } =
      await import('../store/app-settings.js');
    const gitAuthMode = getGithubGitAuthMode();
    // Orchestrators use Sideboard MCP across registered repos — not a single worktree PR playbook.
    const worktreeDirective =
      isOrchestration
        ? null
        : formatWorktreeDirective(fresh, {
            githubSlug: turnOrigin?.forge === 'github' ? turnOrigin.slug : await withTimeout(resolveGithubRepoSlug(fresh.worktreePath), 8_000, 'resolveGithubRepoSlug').catch(() => null),
            originForge: turnOrigin?.forge ?? null,
            originSlug: turnOrigin?.slug ?? null,
            gitAuthMode,
            activeRuns: annotateDevAccessRuns(
              mergeWorktreeActiveRuns(
                threadsSharingWorktree(fresh.worktreePath),
              ).activeRuns,
              listRunScripts(fresh.worktreePath, fresh.repoPath),
              fresh.worktreePath,
            ),
          });
    const artifactDirective = formatArtifactDirective();
    const longRunningDirective =
      isOrchestration ? null : formatLongRunningDirective();
    const optionalServicesDirective =
      isOrchestration
        ? null
        : await formatOptionalServicesDirectiveForTurn(loadAppSettings().integrations);
    const freshIssueTicket = issueTicketFromThread(fresh, resolveEffectiveIssueSource());
    const issueToolsDirective =
      isOrchestration
        ? null
        : formatIssueToolsDirective({
            linear: isLinearConnected(),
            abletime: isAbleTimeConnected(),
            github: true,
            ticketId: freshIssueTicket?.id,
            ticketProvider: freshIssueTicket?.provider,
          });
    const reviewWriteGateDirective =
      isOrchestration ||
      !isReviewWriteGatedThread(
        fresh,
        fresh.worktreePath ? threadsSharingWorktree(fresh.worktreePath) : [],
      )
        ? null
        : formatReviewWriteGateDirective();
    let viewerContextDirective: string | null = null;
    let envDirective: string | null = null;
    if (!isOrchestration) {
      const repo = fresh.repoPath || fresh.worktreePath;
      try {
        viewerContextDirective = formatViewerContextDirective(resolveViewerProfileForRepo(repo));
      } catch {
        viewerContextDirective = formatViewerContextDirective(resolveViewerProfileForRepo());
      }
      envDirective = formatEnvDirective(projectNameForRepoPath(repo));
    }
    const settings = loadWorkspaceSettings(fresh.worktreePath, fresh.repoPath);
    let renameBranchDirective: string | null = null;
    if (!isOrchestration && autoRenameBranchEnabled()) {
      const { resolveGitBranchPrefix } = await import('../git/branch-prefix.js');
      renameBranchDirective = formatRenameBranchDirective(fresh, {
        customPrompt: settings?.prompts?.renameBranch,
        branchPrefix: resolveGitBranchPrefix({
          setting: gitBranchPrefixSetting(),
        }),
      });
    }
    // CLIs auto-load CLAUDE.md / AGENTS.md from the worktree — do not duplicate
    // them in the user message. Brightsy's runner adds AGENTS.md / CLAUDE.md itself.
    // Fresh / compacted sessions have no CLI resume — seed from Sideboard history.
    let seed: string | null = null;
    // Brightsy resends structured history, tool calls included, so it takes no
    // text seed (agents/brightsy-history.ts).
    const seeds = (t: Thread) =>
      t.agent === 'brightsy' ? null : buildSessionSeed(t.messages.slice(0, -1));
    if (!fresh.sessionId) seed = seeds(fresh);

    // Fresh orchestration sessions get audience + workspace inventory.
    // Fleet playbook is AGENTS.md in the global cwd. CLAUDE.md imports it.
    // Every turn also gets coordinatorTurnReminder in agentPrompt.
    let coordinatorDirective: string | null = null;
    if (isOrchestration) {
      if (isGlobalThread(fresh)) {
        ensureGlobalCoordinatorCwd();
      }
      if (!fresh.sessionId) {
        const inventory = await enrichWorkspacesWithGithub(deps.listWorkspaces());
        coordinatorDirective = coordinatorSystemPrompt({
          goal: fresh.sourceRef || fresh.title || 'Orchestration',
          parentId: fresh.id,
          workspaces: inventory,
          audience: /^(Slack DM|Slack @mention)(?:\n|$)/.test(
            expandedPrompt.trim(),
          )
            ? 'slack'
            : 'desktop',
        });
      }
    }

    // Worktree / artifact playbooks only on a fresh session. Resumed CLI sessions
    // already have them; adapters also drop cachedPrefix on resume.
    const cachedPrefix = fresh.sessionId
      ? ''
      : [
          coordinatorDirective,
          worktreeDirective,
          optionalServicesDirective,
          issueToolsDirective,
          reviewWriteGateDirective,
          viewerContextDirective,
          envDirective,
          artifactDirective,
          longRunningDirective,
          renameBranchDirective,
          seed,
        ]
          .filter(Boolean)
          .join('\n\n---\n\n');

    return {
      thread: fresh,
      cachedPrefix,
      systemPrompt: turnReminders,
      promptForAgent: () => {
        return promptAfterJoinedSteer({
        draft: deps.openSteerPrompt.get(threadId),
        autoContinue, expandedAttachments,
        threadId,
        promptText,
        agentPrompt,
        expandedPrompt,
        worktreePath: fresh.worktreePath, repoPath: fresh.repoPath,
        gitForge: turnOrigin?.forge,
      });
      },
      retryPrefix: (retryThread) => {
        const retrySeed = seeds(retryThread);
        return [
          coordinatorDirective,
          worktreeDirective,
          optionalServicesDirective,
          issueToolsDirective,
          reviewWriteGateDirective,
          viewerContextDirective,
          envDirective,
          artifactDirective,
          longRunningDirective,
          renameBranchDirective,
          retrySeed,
        ]
          .filter(Boolean)
          .join('\n\n---\n\n');
      },
      peerNotes,
    };
}

/**
 * A turn in a checkout this process must not read (it belongs to another
 * user): the person's message as sent, plus the chat's history when there is
 * no session to resume.
 */
export function composeIsolatedTurn(deps: ComposeDeps, turn: TurnRequest): ComposedTurn {
  const thread = deps.requireThread(turn.threadId);
  const seed = (t: Thread) => buildSessionSeed(t.messages.slice(0, -1)) ?? '';
  // A resumed session may lack what ran on the other machine: the note saying so goes with the message.
  const missed = thread.sessionId ? formatInjectedNoticesForTurn(pendingInjectedNotices(thread.messages, (text) => text.startsWith(CLOUD_ALSO_PREFIX) || text.startsWith(CLOUD_TEXT_PREFIX))) : null;
  return {
    thread,
    cachedPrefix: thread.sessionId ? '' : seed(thread),
    systemPrompt: undefined,
    promptForAgent: () => {
      const draft = deps.openSteerPrompt.get(turn.threadId);
      if (draft) draft.spawned = true;
      // A prompt automation's run brings its files; a device's send to the cloud carries none.
      const files = attachmentBlock(turn.turnAttachments ?? []);
      return [missed, draft?.text ?? turn.promptText, files || null].filter((part) => part !== null).join('\n\n');
    },
    retryPrefix: seed,
    peerNotes: null,
  };
}
