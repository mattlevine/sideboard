import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createClippedMcpServer, registeredMcpTools } from './wrap-mcp-tools.js';
import { applyToolAnnotations } from './tool-annotations.js';
import { applyExternalProfile, type ExternalToolGates } from './external-profile.js';
import { EXTERNAL_MCP_INSTRUCTIONS } from './instructions.js';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { getOrchestrator } from '../orchestrator/orchestrator.js';
import { waitEventFields, waitInboxReady } from '../orchestrator/wait-inbox.js';
import { needsCoordinatorAction } from '../orchestrator/task-state.js';
import { listBranches, listPrs, resolveProjectRemoteTag, canonicalizeRepoPath } from '../git/worktree.js';
import { listIssues } from '../integrations/issues.js';
import { createGlobalChat, GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import { updateThread, withThreadLock } from '../store/thread-store.js';
import { isPidAlive } from '../orchestrator/agent-pid.js';
import { sendPeerNote } from '../orchestrator/peer-notes.js';
import { maxOrchThreads } from '../store/app-settings.js';
import { OutsideOrchestrator, registerOutsideOrchestratorTools, type OutsideOrchestratorDeps } from './outside-orchestrator.js';
import { chatOwnedByOrchestrator, registerOrgTools, sendToChatOwnedBy } from './org-tools.js';
import { listModelsForAgent } from '../agents/list-models.js';
import {
  sideboardMcpProfile,
  SIDEBOARD_THREAD_ID_ENV,
  shouldRegisterMcpWaitForTurn,
  worktreeMcpToolNames,
} from './profile.js';
import {
  PRESENT_PLAN_REQUIRES_PLAN_MODE,
  PRESENT_PLAN_TOOL_DESCRIPTION,
  shouldRegisterPresentPlan,
  threadMayPresentPlan,
} from '../plan/plan-present.js';
import { resolveRunScriptThreadRef } from './run-script-ref.js';
import { checkRepoPath } from './repo-path.js';
import { registerComputerUseTool } from './computer-use-tool.js';
import { PILOT_TOOL_DESCRIPTIONS } from '../agent-rpc/pilot-tools.js';
import { workspaceAgentChatSummaries } from '../threads/chat-tabs.js';
import { applyWorkspaceTags, workspaceTagTargetRef } from '../threads/workspace-tags.js';
import { applyWakeOnGithubEdges, wakeOnGithubEdgesTargetRef } from '../threads/wake-on-github-edges.js';
import { createOrchChildThread } from './create-orch-child.js';
import { callerIsLeadAgent, registerLeadMemoryTool } from './lead-memory-tool.js';
import { registerAnswerAskTool } from './answer-ask-tool.js';
import { agentBlockFields, chatBlockedSuffix, stampAskUserBlock, stampNotifyBlock, stampPlanBlock } from '../orchestrator/agent-block.js';
import {
  getOrchestratorPayload,
  notifyOrchestrator,
  resolveNotifyCallerThread,
} from '../orchestrator/notify-orchestrator.js';
import {
  activeRunPreview,
  runScriptPreview,
  type DevPreview,
} from '../hook/dev-preview.js';
import { localhostPreviewUrl } from '../agents/instructions.js';
import {
  DEFAULT_RUN_LOG_TAIL_CHARS,
  MAX_RUN_LOG_CHARS,
  sliceRunLogOutput,
} from '../store/run-log.js';
import {
  mcpWaitTaskHint,
  mcpWaitForTurnTimeoutMs,
  waitForTurnToolResult,
} from './wait-for-turn.js';
import {
  mcpWaitForJobTimeoutMs,
  stopDetachedJob,
  waitForDetachedJob,
} from './wait-for-job.js';
import { isInternalAgentStatusText } from '../agents/message-parts.js';
import { readTurnLive } from '../store/turn-live.js';
import { childThreadRefs, lastMessagePreview } from './thread-visibility.js';
import { registerConnectedIssueVendorTools } from './issue-vendor-tools.js';
import { registerViewerContextTools } from './viewer-context-tools.js';
import {
  applyIssueListWindow,
  clampMcpIssueLimit,
  formatListedIssuesForMcp,
  mcpIssueUpdatedSinceSchema,
  mcpJson,
} from './issue-list.js';
import { formatMcpPrList } from './pr-list.js';
import { resolveListPrsOptions } from '../git/list-prs.js';
import {
  formatWorkspaceProfileSuffix,
  loadAppSettings,
  resolveProjectReviewLabel,
  resolveViewerProfile,
  resolveViewerProfileForRepo,
} from '../store/app-settings.js';
import { registerArchiveTools } from './archive-tools.js';
import { registerScheduleTools } from './schedule-tools.js';
import { registerFollowUpTools } from './follow-up-tools.js';
import { classifyTurnFailure } from '../agents/turn-failure-class.js';
import { registerOrderTools } from './order-tools.js';
import { registerPeerTools } from './peer-tools.js';
import { registerMcpServersTool } from './mcp-servers-tool.js';
import { registerSettingsTools } from './settings-tools.js';
import { registerAskUserTool, registerPresentArtifactTool, registerPresentSchemaTool } from './present-tools.js';
import {
  attachSideboardCard,
  clientRendersCards,
  OUTSIDE_SIDEBOARD_TEXT,
  outsideSideboardChat,
  registerSideboardCardResources,
} from './cards/index.js';
import { AGENT_GIT_ACTIONS } from '../git/agent-git-actions.js';
import { formatGhLandError } from '../git/gh-errors.js';
import { warmGithubAgentAuth } from '../git/git-auth-mode.js';
import { getHomeBoardInputs } from '../board/load-home-board.js';
import {
  BOARD_COLUMN_DEFS,
  assembleHomeBoard,
  findBoardIssue,
  findBoardPin,
  findBoardPr,
  HOME_BOARD_AGENT_HINT,
  findLiveThreadForCreate,
  type BoardColumnId,
  type BoardKindFilter,
  type BoardOwnershipFilter,
} from '../board/home-board.js';
import { getGitHubStatus } from '../integrations/github.js';
import { createCloudWorkspaceFromTool } from './create-cloud-workspace.js';
import { registerAdoptChatTool } from './adopt-chat-tool.js';
import { ACP_HARNESS_ID_VALUES, type ThreadAttachment } from '../types/thread.js';

function previewHint(preview: DevPreview): string {
  return preview === 'window'
    ? 'Electron: the native window is the app. url is the renderer/HMR origin only — do not open it in a browser (no preload/IPC).'
    : 'Open url in a browser, curl, or Playwright to use the app.';
}

/**
 * Sideboard MCP server — agent-facing judgment surface.
 * Deliberately excludes ready-for-review confirm_land and purge_chat.
 * Orchestrators commit, push, and open PRs via `ask_git` / `send_to_chat`
 * — they do not run git/gh from the synthetic home. `ask_git` pushes itself when
 * the worktree is already clean. Merge (`ask_git` action=merge) only when the
 * user explicitly asked.
 */
export async function startMcpServer(): Promise<void> {
  const server = await createSideboardMcpServer();
  await server.connect(new StdioServerTransport());
}

let processBoot: Promise<void> | null = null;
async function bootMcpProcess(orch: ReturnType<typeof getOrchestrator>): Promise<void> {
  try {
    await warmGithubAgentAuth();
  } catch (err) {
    console.error(
      '[sideboard-mcp] GitHub agent auth warm skipped:',
      err instanceof Error ? err.message : err,
    );
  }
  // Match desktop concurrency (caps are per-process; MCP would otherwise default to 3).
  try {
    const { maxConcurrentAgents } = await import('../store/app-settings.js');
    orch.setMaxConcurrent(maxConcurrentAgents());
  } catch {
    // Best-effort — keep constructor default.
  }
  // Do not reclaim "stale running" turns — MCP runs in a separate process from
  // the desktop orchestrator that owns activeTurns. Reclaiming here falsely
  // marks live parent turns as "Process died (reconciled on startup)".
  // Do not drain the whole fleet on every MCP stdio boot (present_* / tool
  // calls): that steals queues into a short-lived process. send_to_chat
  // also skips drain while a desktop host pid is alive — otherwise the
  // worktree Cursor/Claude child runs here with no renderer IPC (blank chat)
  // and desktop Stop/Send now cannot see activeTurns. Desktop adopts
  // persisted queues via the thread-store watcher instead.
  try {
    await orch.reconcile(undefined, { reclaimStaleTurns: false, drainQueues: false });
  } catch (err) {
    console.error(
      '[sideboard-mcp] reconcile on boot failed (continuing):',
      err instanceof Error ? err.message : err,
    );
  }
}
/**
 * Build the server with every tool for this process's profile, not yet connected (tests use an in-memory transport).
 * `profile: 'external'` pins the outside-app profile whatever the env says (the HTTP connector never serves more).
 */
export async function createSideboardMcpServer(opts: { profile?: 'external' } = {}): Promise<McpServer> {
  const orch = getOrchestrator();
  await (processBoot ??= bootMcpProcess(orch)); // HTTP builds a server per session; boot once per process.

  // Another app started this server (no calling Sideboard chat): serve
  // Sideboard's MCP App cards so hosts that render them show UI inline, and
  // let that chat take on an orchestrator (run_as_orchestrator) if asked.
  const outside = opts.profile === 'external' || outsideSideboardChat();
  const profile = opts.profile ?? sideboardMcpProfile();
  // Another app started this server without asking for `full`: it gets the
  // external profile (mcp/external-profile.ts), applied after registration.
  const externalProfile = profile === 'external';
  let outsideOrch: OutsideOrchestrator | null = null;
  let externalGates: ExternalToolGates | null = null;
  // An orchestrator this chat runs gets its held wakes on every tool result.
  // The external profile lists the plan tools once that orchestrator exists.
  const server = createClippedMcpServer(
    async () => {
      externalGates?.setOrchestrator(Boolean(outsideOrch?.currentId()));
      return outsideOrch ? outsideOrch.takeInbox() : null;
    },
    { instructions: externalProfile ? EXTERNAL_MCP_INSTRUCTIONS : undefined },
  );
  if (outside) registerSideboardCardResources(server);
  /** The orchestrator this caller acts as: its Sideboard chat's env id, or the one an outside chat runs. */
  const callerOrchestratorId = (): string | undefined =>
    process.env.SIDEBOARD_ORCHESTRATOR_THREAD_ID?.trim() || outsideOrch?.currentId() || undefined;
  /** Whose queued wake a wait takes (`wait-inbox.ts`): the orchestrator, else this chat (a review it requested). */
  const waitCallerId = (): string | undefined => callerOrchestratorId() || process.env[SIDEBOARD_THREAD_ID_ENV]?.trim() || undefined;
  // Worktree profile: present_* / ask_user / wait_for_job / stop_job /
  // list_run_scripts / run_dev_script / stop_dev_script / get_run_log /
  // notify_orchestrator / viewer context + Account issue tools
  // (GitHub / Linear / AbleTime) + local schedules. Fleet list_*, Slack,
  // and create/send stay on orchestration (tools are the cached prefix).
  const worktreeProfile = profile === 'worktree';
  const notifyParent = async (input: {
    reason: 'input-required' | 'blocked';
    message: string;
  }): Promise<void> => {
    if (!worktreeProfile) return;
    try {
      const child = resolveNotifyCallerThread();
      await notifyOrchestrator({
        child,
        reason: input.reason,
        message: input.message,
        send: (id, prompt, opts) => orch.send(id, prompt, opts),
      });
    } catch {
      /* no parent, missing thread, tests */
    }
  };
  registerViewerContextTools(server);
  if (worktreeProfile) {
    registerConnectedIssueVendorTools(server);
  }

  if (!worktreeProfile) {
  registerSettingsTools(server, () => {
    const chatId = callerOrchestratorId();
    return { chatId, title: chatId ? orch.getThread(chatId)?.title : undefined };
  });
  server.tool(
    'list_projects',
    'One line per registered project: name, path (the repoPath other tools take), origin as host:owner/repo, and project context when set.',
    {},
    async () => {
      const workspaces = orch.listWorkspaces();
      const lines = await Promise.all(
        workspaces.map(async (w) => {
          const tag = await resolveProjectRemoteTag(w.path).catch(() => null);
          let profile;
          try {
            profile = resolveViewerProfileForRepo(w.path);
          } catch {
            profile = resolveViewerProfile();
          }
          const suffix = formatWorkspaceProfileSuffix(profile);
          return tag
            ? `${w.name}  ${w.path}  ${tag}${suffix}`
            : `${w.name}  ${w.path}${suffix}`;
        }),
      );
      return {
        content: [
          { type: 'text', text: lines.join('\n') || '(no projects)' },
        ],
      };
    },
  );

  server.tool(
    'list_chats',
    'One line per live chat: id, status, agent, project, title, parent, last message, blocked: when it waits on a person, progress, and a sideboard://chat/<id> link. Archived chats: list_archive.',
    {},
    async () => {
      const threads = orch.getThreads();
      const lines = threads.map((t) => {
        const repo =
          t.repoPath === GLOBAL_WORKSPACE_ID
            ? 'Orchestration'
            : basename(t.repoPath) || t.repoPath;
        const live = orch.threadLooksLive(t) ? readTurnLive(t.id) : null;
        const parent = t.parentThreadId ? `  parent:${t.parentThreadId.slice(0, 8)}` : '';
        const preview = lastMessagePreview(t.messages, 80);
        const previewBit = preview ? `  ${preview}` : '';
        const err = t.lastError ? `  error:${t.lastError.replace(/\s+/g, ' ').slice(0, 60)}` : '';
        const progress =
          live?.summary && !isInternalAgentStatusText(live.summary) ? `  ${live.summary}` : '';
        return `${t.id.slice(0, 8)}  ${t.status.padEnd(9)}  ${t.agent.padEnd(8)}  ${repo}  ${t.sourceType}:${t.sourceRef}  ${t.title}${parent}${previewBit}${chatBlockedSuffix(t)}${err}  sideboard://chat/${t.id}${t.devPort ? `  http://localhost:${t.devPort}` : ''}${progress}`;
      });
      return {
        content: [{ type: 'text', text: lines.join('\n') || '(no chats)' }],
      };
    },
  );

  const listBoardTool = server.tool(
    'list_board',
    'Home board: one card per workspace checkout (each can hold several agent chats). Columns: new (no PR), draft, review (open PR), approved, done (merged). Excludes orchestration chats and archived workspaces.',
    {
      query: z
        .string()
        .optional()
        .describe('Matches title, id, labels, tags, repo'),
      repoPath: z.string().optional(),
      kind: z
        .enum(['all', 'tickets', 'prs', 'branches', 'threads'])
        .optional(),
      ownership: z
        .enum(['all', 'mine', 'reviewing'])
        .optional()
        .describe('mine = your PRs or local WIP; reviewing = others\' PRs. Default all.'),
      column: z
        .enum(['new', 'draft', 'review', 'approved', 'done', 'needs_you'])
        .optional()
        .describe('One column; totals still count all. needs_you is an alias for new.'),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Max cards per column (default 40); hidden counts the rest.'),
    },
    async ({ query, repoPath, kind, ownership, column, limit }) => {
      let projectFilter: string | undefined;
      if (repoPath?.trim()) {
        const checked = await checkRepoPath(repoPath, { registered: true });
        if (!checked.ok) return checked.result;
        projectFilter = checked.root;
      }
      const workspaces = orch.listWorkspaces();
      const all = orch.getThreads(true);
      const names = new Map(workspaces.map((w) => [w.path, w.name]));
      const github = await getGitHubStatus();
      const snap = assembleHomeBoard({
        threads: all.filter((t) => t.status !== 'archived'),
        query,
        repoPath: projectFilter,
        kind: (kind ?? 'all') as BoardKindFilter,
        ownership: (ownership ?? 'all') as BoardOwnershipFilter,
        viewerLogin: github.login ?? '',
        column: (column === 'needs_you' ? 'new' : column) as BoardColumnId | undefined,
        limit,
        workspaceName: (path) => names.get(path) ?? '',
      });
      return mcpJson({
        columns: snap.columns,
        hidden: snap.hidden,
        totals: snap.totals,
        columnDefs: BOARD_COLUMN_DEFS,
        hint: HOME_BOARD_AGENT_HINT,
      });
    },
  );
  if (outside) attachSideboardCard(listBoardTool, 'board');

  server.tool(
    'get_chat',
    'Chat summary: status, last message, parentChatId, child chats, stillRunning, progress, usage and lastTurnUsage (tokens, costUsd when reported), and blockedReason (why it waits on a person).',
    { ref: z.string() },
    async ({ ref }) => {
      const t = orch.getThread(ref);
      if (!t) {
        return { content: [{ type: 'text', text: `Chat not found: ${ref}` }], isError: true };
      }
      const stillRunning = orch.threadLooksLive(t);
      const live = stillRunning ? readTurnLive(t.id) : null;
      const liveSummary =
        live?.summary && !isInternalAgentStatusText(live.summary) ? live.summary : null;
      const spend = orch.getThreadUsage(t.id);
      const summary = {
        id: t.id,
        title: t.title,
        status: t.status,
        agent: t.agent,
        sourceType: t.sourceType,
        sourceRef: t.sourceRef,
        branchName: t.branchName,
        worktreePath: t.worktreePath,
        sessionId: t.sessionId,
        parentChatId: t.parentThreadId,
        parentThreadId: t.parentThreadId,
        tags: t.tags ?? [],
        children: childThreadRefs(t.id, orch.getThreads(false)),
        queueLength: t.queue.length,
        messageCount: t.messages.length,
        lastText: lastMessagePreview(t.messages, 240),
        devPort: t.devPort,
        prUrl: t.prUrl,
        lastError: t.lastError ?? null,
        ...agentBlockFields(t),
        stillRunning,
        progress:
          liveSummary ??
          (stillRunning && t.status === 'queued'
            ? 'Queued — waiting for a concurrency slot'
            : null),
        lastActivityAt: live?.updatedAt ?? null,
        usage: spend.usage,
        lastTurnUsage: spend.lastTurnUsage,
      };
      return mcpJson(summary);
    },
  );
  }

  const mcpCatalog = new Set(worktreeMcpToolNames());
  registerPresentArtifactTool(server, mcpCatalog, outside);
  registerAskUserTool(server, {
    outside,
    // Only a Sideboard chat has a composer, a Needs you mark, and a parent to wake.
    onAsked: async (questions) => {
      await notifyParent({
        reason: 'input-required',
        message: stampAskUserBlock(resolveNotifyCallerThread, questions),
      });
    },
  });

  const callingThreadId = process.env[SIDEBOARD_THREAD_ID_ENV]?.trim() || '';
  const callingThread = callingThreadId ? orch.getThread(callingThreadId) : null;
  if (shouldRegisterPresentPlan(callingThread)) {
    server.tool(
      'present_plan',
      PRESENT_PLAN_TOOL_DESCRIPTION,
      {
        title: z
          .string()
          .optional()
          .describe('Plan title (default Plan)'),
        content: z
          .string()
          .min(1)
          .describe('Full plan markdown'),
        thread_id: z
          .string()
          .optional()
          .describe('Chat id when cwd is not the worktree'),
      },
      async ({ title, content, thread_id }) => {
        const { writePlanFile } = await import('../plan/plan-file.js');
        const ref = thread_id?.trim() || callingThreadId;
        const t = ref ? orch.getThread(ref) : null;
        if (t && !threadMayPresentPlan(t)) {
          return mcpJson(
            { ok: false, error: PRESENT_PLAN_REQUIRES_PLAN_MODE },
            true,
          );
        }
        let root = process.cwd();
        if (t?.worktreePath?.trim()) root = t.worktreePath;
        const path = writePlanFile(root, content);
        const payload = {
          ok: true,
          path,
          title: stampPlanBlock(t?.id, title),
          message:
            'Plan saved to .context/attachments/plan.md and shown in Sideboard chat for approval.',
        };
        return mcpJson(payload);
      },
    );
  }

  registerPresentSchemaTool(server, outside);
  server.tool(
    'present_files',
    'Open Sideboard’s Files pane, a file manager to browse, upload, and pick files.',
    {
      title: z.string().optional().describe('Default Files'),
      datasource: z
        .enum(['brightsy', 'memory'])
        .optional()
        .describe('brightsy (default): account storage, needs login. memory: session demo store.'),
      path: z.string().optional().describe('Initial folder'),
      pane_id: z.string().optional().describe('Reuse to update the same pane'),
    },
    async (args) => {
      const id =
        args.pane_id?.trim() ||
        `files_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const payload = {
        ok: true,
        pane_id: id,
        title: args.title?.trim() || 'Files',
        datasource: args.datasource ?? 'brightsy',
        path: args.path,
        message: outside
          ? OUTSIDE_SIDEBOARD_TEXT.paneNone
          : 'Files pane accepted. Sideboard desktop opens the Files column beside chat.',
      };
      return mcpJson(payload);
    },
  );

  if (mcpCatalog.has('wait_for_job')) {
    server.tool(
      'wait_for_job',
      PILOT_TOOL_DESCRIPTIONS.wait_for_job,
      {
        id: z
          .string()
          .describe('Job id given to detached-job.cjs start'),
        timeoutMs: z.number().optional(),
      },
      async ({ id, timeoutMs }) => {
        const caller = waitCallerId();
        const result = await waitForDetachedJob(process.cwd(), id, {
          timeoutMs: mcpWaitForJobTimeoutMs(timeoutMs),
          until: () => waitInboxReady(caller),
        });
        return mcpJson({ ...result, ...waitEventFields(await orch.takeWaitEvents(caller)) });
      },
    );

    server.tool(
      'stop_job',
      PILOT_TOOL_DESCRIPTIONS.stop_job,
      {
        id: z
          .string()
          .describe('Job id given to detached-job.cjs start'),
        reason: z
          .string()
          .optional()
          .describe('Why it is stopping'),
      },
      async ({ id, reason }) => {
        const result = await stopDetachedJob(process.cwd(), id, { reason });
        return mcpJson(result);
      },
    );
  }

  server.tool(
    'list_run_scripts',
    'List this chat\'s .sideboard/.conductor run scripts and which are active, each with preview (url or window, as run_dev_script returns).',
    {
      ref: z
        .string()
        .optional()
        .describe('Chat id; omit on a worktree turn'),
    },
    async ({ ref }) => {
      try {
        const threadRef = resolveRunScriptThreadRef(ref);
        const worktreePath = orch.getThread(threadRef)?.worktreePath ?? '';
        const scripts = orch.listThreadRunScripts(threadRef).map((script) => ({
          ...script,
          preview: runScriptPreview(script, worktreePath),
        }));
        const active = orch.getActiveRuns(threadRef).map((run) => {
          const preview = activeRunPreview(run.scriptName, scripts, worktreePath);
          return {
            ...run,
            url: localhostPreviewUrl(run.port),
            preview,
            hint: previewHint(preview),
          };
        });
        return mcpJson({ scripts, active, ref: threadRef });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text', text: message }], isError: true };
      }
    },
  );

  server.tool(
    'run_dev_script',
    'Start a .sideboard/.conductor run script (the Dev button) on its own port; others keep running. Do not also run it via detached-job or a shell. Returns {port, ports, url, preview, hint}. The port is SIDEBOARD_PORT, not 3000. preview=window: the Electron window is the app, not url.',
    {
      ref: z
        .string()
        .optional()
        .describe('Chat id; omit on a worktree turn'),
      name: z
        .string()
        .optional()
        .describe('Script name (default script if omitted)'),
    },
    async ({ ref, name }) => {
      try {
        const threadRef = resolveRunScriptThreadRef(ref);
        const result = await orch.startDev(threadRef, name);
        const worktreePath = orch.getThread(threadRef)?.worktreePath ?? '';
        const scripts = orch.listThreadRunScripts(threadRef);
        const preview = activeRunPreview(result.scriptName, scripts, worktreePath);
        return mcpJson({
          port: result.port,
          scriptName: result.scriptName,
          ports: result.ports,
          url: localhostPreviewUrl(result.port),
          preview,
          hint: previewHint(preview),
          ref: threadRef,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text', text: message }], isError: true };
      }
    },
  );

  server.tool(
    'stop_dev_script',
    'Stop a run script started by run_dev_script or the Dev button.',
    {
      ref: z
        .string()
        .optional()
        .describe('Chat id; omit on a worktree turn'),
      name: z
        .string()
        .optional()
        .describe('Script to stop; omit to stop all'),
    },
    async ({ ref, name }) => {
      try {
        const threadRef = resolveRunScriptThreadRef(ref);
        await orch.stopDev(threadRef, name);
        return mcpJson({ ok: true, ref: threadRef, stopped: name ?? 'all' });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text', text: message }], isError: true };
      }
    },
  );

  server.tool(
    'get_run_log',
    'Read a run script\'s terminal output (stdout and stderr), from the end.',
    {
      ref: z
        .string()
        .optional()
        .describe('Chat id; omit on a worktree turn'),
      name: z
        .string()
        .optional()
        .describe('Script name (default script if omitted)'),
      tail: z
        .number()
        .int()
        .min(1)
        .max(MAX_RUN_LOG_CHARS)
        .optional()
        .describe(
          `Characters from the end (default ${DEFAULT_RUN_LOG_TAIL_CHARS})`,
        ),
    },
    async ({ ref, name, tail }) => {
      try {
        const threadRef = resolveRunScriptThreadRef(ref);
        const snap = orch.getRunLog(threadRef, name);
        const sliced = sliceRunLogOutput(snap.output, tail ?? DEFAULT_RUN_LOG_TAIL_CHARS);
        let hint: string | undefined;
        if (!sliced.output && snap.running) {
          hint =
            'Script is running but this Sideboard has no captured lines yet (started before run-log persistence, or it has not printed). New output will appear here.';
        } else if (!sliced.output) {
          hint =
            'No captured output. Start the script with run_dev_script, or it exited without printing.';
        } else if (sliced.truncated) {
          hint = `Truncated to the last ${sliced.output.length} of ${sliced.outputChars} characters. Pass a larger tail if you still need earlier lines.`;
        }
        return mcpJson({
          scriptName: snap.scriptName,
          running: snap.running,
          exitCode: snap.exitCode,
          output: sliced.output,
          truncated: sliced.truncated,
          outputChars: sliced.outputChars,
          hint,
          ref: threadRef,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text', text: message }], isError: true };
      }
    },
  );

  registerComputerUseTool(server, mcpCatalog);

  if (worktreeProfile) {
    server.tool(
      'get_orchestrator',
      'The orchestration chat that opened this workspace: id, title, status, agent, sideboard://chat link. connected=false when none did.',
      {},
      async () => {
        try {
          const child = resolveNotifyCallerThread();
          return mcpJson(getOrchestratorPayload(child, (id) => orch.getThread(id)));
        } catch (err) {
          const text = err instanceof Error ? err.message : String(err);
          return { content: [{ type: 'text', text }], isError: true };
        }
      },
    );
    server.tool(
      'notify_orchestrator',
      'Send the parent orchestrator a short status so it need not poll. ask_user is for the person.',
      {
        message: z
          .string()
          .min(1)
          .max(1500)
          .describe('What it should know'),
        reason: z
          .enum(['input-required', 'blocked'])
          .optional()
          .describe(
            'blocked (default): you need the coordinator. Not on Needs you; it sees blockedReason until the next user message here. input-required: waiting on the user here.',
          ),
      },
      async ({ message, reason }) => {
        try {
          const child = resolveNotifyCallerThread();
          const result = await notifyOrchestrator({
            child,
            reason: stampNotifyBlock(child.id, reason, message),
            message,
            send: (id, prompt, opts) => orch.send(id, prompt, opts),
          });
          if (!result.ok) {
            return {
              content: [{ type: 'text', text: result.error }],
              isError: true,
            };
          }
          return mcpJson({
            ok: true,
            parentThreadId: result.parentThreadId,
            reason: reason ?? 'blocked',
            ...(result.deduped ? { deduped: true } : {}),
          });
        } catch (err) {
          const text = err instanceof Error ? err.message : String(err);
          return { content: [{ type: 'text', text }], isError: true };
        }
      },
    );
  }

  registerScheduleTools(server);
  registerFollowUpTools(server);
  registerOrderTools(server);
  registerPeerTools(server);
  if (!worktreeProfile) registerMcpServersTool(server);

  server.tool(
    'set_workspace_tags',
    `Set tags on ${worktreeProfile ? 'this workspace only' : 'a project workspace (not an orchestration chat)'}. mode=replace (default), add, or remove.`,
    {
      ref: z
        .string()
        .optional()
        .describe(
          worktreeProfile
            ? 'Omit for this chat; must be on this checkout'
            : 'Chat id on the workspace',
        ),
      tags: z
        .union([z.string(), z.array(z.string())])
        .describe('Labels; a string may be comma-separated'),
      mode: z.enum(['replace', 'add', 'remove']).optional(),
    },
    async ({ ref, tags, mode }) => {
      try {
        const callerId = process.env[SIDEBOARD_THREAD_ID_ENV]?.trim() || '';
        const target = workspaceTagTargetRef({
          ownWorktreeOnly: worktreeProfile,
          caller: callerId ? orch.getThread(callerId) : null,
          requestedRef: ref,
          find: (id) => orch.getThread(id),
        });
        const thread = applyWorkspaceTags(target, tags, mode ?? 'replace');
        return mcpJson({
          id: thread.id,
          worktreePath: thread.worktreePath,
          tags: thread.tags ?? [],
          chats: workspaceAgentChatSummaries(thread.worktreePath),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return mcpJson({ ok: false, message }, true);
      }
    },
  );

  server.tool(
    'set_wake_on_github_edges',
    `Opt ${worktreeProfile ? 'this checkout' : 'a project workspace (not an orchestration chat)'} in or out of orchestrator wakes on failing CI or a review request. Works only while Settings → Advanced → Wake orchestrator on CI / review-requested is on; leave that switch to the person.`,
    {
      ref: z
        .string()
        .optional()
        .describe(
          worktreeProfile
            ? 'Omit for this chat; must be on this checkout'
            : 'Chat id on the workspace',
        ),
      enabled: z.boolean(),
    },
    async ({ ref, enabled }) => {
      try {
        const callerId = process.env[SIDEBOARD_THREAD_ID_ENV]?.trim() || '';
        const target = wakeOnGithubEdgesTargetRef({
          ownWorktreeOnly: worktreeProfile,
          caller: callerId ? orch.getThread(callerId) : null,
          requestedRef: ref,
          find: (id) => orch.getThread(id),
        });
        const thread = applyWakeOnGithubEdges(target, enabled);
        return mcpJson({
          id: thread.id,
          worktreePath: thread.worktreePath,
          wakeOnGithubEdges: thread.wakeOnGithubEdges === true,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return mcpJson({ ok: false, message }, true);
      }
    },
  );

  if (!worktreeProfile) {
  registerConnectedIssueVendorTools(server);
  const { getCaffeinateHold, setCaffeinateHold } = await import(
    '../store/caffeinate-hold.js'
  );
  const { resolveNewThreadOptions, resolveThreadDefaults } = await import(
    '../store/app-settings.js'
  );
  const accountDefaults = resolveThreadDefaults();

  server.tool(
    'set_caffeinate',
    'Keep this Mac awake across turns (caffeinate, macOS only). A connected phone already does. Release when the person is done; closing or archiving this chat also releases it.',
    {
      enabled: z
        .boolean()
        .describe('true holds; false releases'),
    },
    async ({ enabled }) => {
      const threadId = process.env.SIDEBOARD_ORCHESTRATOR_THREAD_ID?.trim() || null;
      const state = setCaffeinateHold(enabled, { threadId });
      if (enabled && !state.held) {
        return mcpJson(
          {
            ...state,
            ok: false,
            message:
              state.platform === 'darwin'
                ? 'Could not start caffeinate.'
                : 'Caffeinate is macOS only.',
          },
          true,
        );
      }
      return mcpJson({
        ...getCaffeinateHold(),
        ok: true,
        message: state.held
          ? 'Mac will stay awake until you call set_caffeinate with enabled=false, the user says they are done, or this orchestration chat is closed.'
          : 'Caffeinate hold released. The Mac can sleep (unless Settings caffeinate toggles are on).',
      });
    },
  );

  server.tool(
    'create_workspace',
    `Create a workspace (isolated git checkout and first chat) from a branch, PR, or ticket. A ticket, PR, or named branch has one checkout: an existing one is returned with alreadyStarted=true and its chats. The default branch always gets a new checkout. Each orchestration chat can create up to Settings → Advanced “Max orchestration threads” workspaces (default 5); fork_chat uses no slot.`,
    {
      sourceType: z.enum(['branch', 'pr', 'ticket']),
      sourceRef: z.string(),
      agent: z
        .enum(['claude', 'codex', 'opencode', 'brightsy', 'cursor', 'acp'])
        .optional()
        .describe(
          `Usually omit. Sideboard uses Account default agent (${accountDefaults.agent}); your own agent or cursor is ignored.`,
        ),
      acpHarness: z
        .enum(ACP_HARNESS_ID_VALUES)
        .optional()
        .describe('With agent=acp'),
      model: z
        .string()
        .nullable()
        .optional()
        .describe(
          `Omit for the Account default (${accountDefaults.model?.trim() || 'Auto'}); null forces Auto.`,
        ),
      repoPath: z.string(),
      title: z.string().optional().describe('What the work is, in a few words; names the workspace. A ticket or PR workspace is named for that item.'),
      cowboy: z
        .boolean()
        .optional()
        .describe(
          'Project folder on the default branch, no worktree; land is commit+push. Requires Settings → Advanced → Cowboy mode.',
        ),
      parentChatId: z
        .string()
        .optional()
        .describe(
          'Usually omit; else the exact id from the turn reminder. Never invent or reuse a uuid: a wrong id detaches the child from this chat.',
        ),
      parentThreadId: z
        .string()
        .optional()
        .describe('Alias for parentChatId'),
      tags: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .describe(
          'Labels, array or comma-separated. Added to an existing checkout.',
        ),
      host: z
        .enum(['mac', 'cloud'])
        .optional()
        .describe('Usually omit (this Mac). "cloud" creates it on your cloud host from the pushed branch; needs Settings → Advanced → Cloud workspaces (preview). Nothing local is sent.'),
    },
    async (args) => {
      const checked = await checkRepoPath(args.repoPath, { registered: true });
      if (!checked.ok) return checked.result;
      if (args.host === 'cloud') {
        const text = await createCloudWorkspaceFromTool({ repoPath: checked.root, sourceType: args.sourceType, sourceRef: args.sourceRef, title: args.title });
        return { content: [{ type: 'text', text: text.text }], ...(text.ok ? {} : { isError: true }) };
      }
      const result = await createOrchChildThread(
        orch,
        { ...args, repoPath: checked.root },
        resolveNewThreadOptions,
        callerOrchestratorId(),
      );
      return {
        content: [{ type: 'text', text: result.text }],
        ...(result.ok ? {} : { isError: true }),
      };
    },
  );

  // The lead agent's memory. Only the lead's own MCP child gets it.
  if (callerIsLeadAgent(callerOrchestratorId())) registerLeadMemoryTool(server);
  registerAnswerAskTool(server, orch, callerOrchestratorId);
  registerAdoptChatTool(server, callerOrchestratorId); // S3b (§17.3): a cloud chat's compare-and-set

  // Fleet read, peer notes, and sub-orchestrators. Worktree agents never get these.
  registerOrgTools(server, {
    getThread: (id) => orch.getThread(id),
    getThreads: (includeArchived) => orch.getThreads(includeArchived),
    get callerId() {
      return callerOrchestratorId();
    },
    outside,
    createChat: (opts) => createGlobalChat(opts),
    send: (id, prompt) => orch.send(id, prompt, { followUp: 'join' }),
  });

  if (outside) {
    const outsideDeps: OutsideOrchestratorDeps = {
      getThread: (id) => orch.getThread(id),
      getThreads: (includeArchived) => orch.getThreads(includeArchived),
      createChat: (opts) => createGlobalChat(opts),
      update: (id, patch) => {
        updateThread(id, patch);
      },
      withLock: (id, fn) => withThreadLock(id, fn),
      archive: (id) => orch.archive(id),
      note: (input) => sendPeerNote(input),
      cap: () => maxOrchThreads(),
      pidAlive: (pid) => isPidAlive(pid),
      clientName: () => server.server.getClientVersion()?.name,
    };
    outsideOrch = new OutsideOrchestrator(outsideDeps);
    registerOutsideOrchestratorTools(server, outsideOrch, outsideDeps);
  }

  server.tool(
    'start_board_card',
    'create_workspace for a board card, attaching the issue text when Sideboard finds it. Returns an existing match (alreadyStarted) and its chats.',
    {
      kind: z.enum(['ticket', 'pr', 'branch']),
      ref: z
        .string()
        .describe('Ticket id (ENG-12), PR number, or branch'),
      repoPath: z.string(),
      title: z.string().optional().describe('What the work is, in a few words; names the workspace. A ticket or PR workspace is named for that item.'),
      tags: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .describe(
          'Labels; added to an existing checkout.',
        ),
    },
    async ({ kind, ref, repoPath, title, tags }) => {
      const checked = await checkRepoPath(repoPath, { registered: true });
      if (!checked.ok) return checked.result;
      const root = checked.root;
      const existing = findLiveThreadForCreate(
        {
          sourceType: kind,
          sourceRef: ref.trim(),
          repoPath: canonicalizeRepoPath(root),
          title: title?.trim(),
        },
        orch.getThreads(false).map((t) => ({
          ...t,
          repoPath: canonicalizeRepoPath(t.repoPath),
        })),
      );
      if (existing) {
        const tagged =
          tags === undefined
            ? orch.getThread(existing.id)
            : applyWorkspaceTags(existing.id, tags, 'add');
        return mcpJson({
          alreadyStarted: true,
          id: existing.id,
          title: existing.title,
          status: existing.status,
          tags: tagged?.tags ?? [],
          link: `sideboard://chat/${existing.id}`,
          chats: workspaceAgentChatSummaries(tagged?.worktreePath),
        });
      }

      const workspaces = orch.listWorkspaces();
      const loaded = await getHomeBoardInputs(workspaces);
      const pin = findBoardPin(loaded.pins, kind, ref, root);

      if (kind === 'branch') {
        const sourceRef = pin?.ref === 'default' ? 'default' : (pin?.ref ?? ref.trim());
        const result = await createOrchChildThread(
          orch,
          {
            sourceType: 'branch',
            sourceRef,
            repoPath: root,
            title: title?.trim() || pin?.title || (sourceRef === 'default' ? undefined : sourceRef),
            tags,
          },
          resolveNewThreadOptions,
        );
        return {
          content: [{ type: 'text', text: result.text }],
          ...(result.ok ? {} : { isError: true }),
        };
      }

      if (kind === 'ticket') {
        const issue = findBoardIssue(loaded.issues, ref, root);
        const ident = issue?.identifier ?? ref.trim();
        const attachments: ThreadAttachment[] | undefined = issue
          ? [
              {
                id: randomUUID(),
                name: issue.identifier,
                kind: 'issue',
                content: [
                  `Linked issue: ${issue.identifier} — ${issue.title}`,
                  issue.url ? `URL: ${issue.url}` : null,
                ]
                  .filter(Boolean)
                  .join('\n'),
              },
            ]
          : undefined;
        const result = await createOrchChildThread(
          orch,
          {
            sourceType: 'ticket',
            sourceRef: ident,
            repoPath: root,
            title: title?.trim() || issue?.title,
            attachments,
            tags,
          },
          resolveNewThreadOptions,
        );
        return {
          content: [{ type: 'text', text: result.text }],
          ...(result.ok ? {} : { isError: true }),
        };
      }

      const pr = findBoardPr(loaded.prs, ref, root);
      const number = pr ? String(pr.number) : ref.trim().replace(/^#/, '');
      const result = await createOrchChildThread(
        orch,
        {
          sourceType: 'pr',
          sourceRef: number,
          repoPath: root,
          title: title?.trim() || pr?.title,
          tags,
        },
        resolveNewThreadOptions,
      );
      return {
        content: [{ type: 'text', text: result.text }],
        ...(result.ok ? {} : { isError: true }),
      };
    },
  );

  server.tool(
    'send_to_chat',
    'Send a prompt to a workspace chat. It joins a still-queued prompt or waits behind a started turn. force_stop=true kills the running turn and clears the queue first. Commit, push, PR, and merge go through ask_git. Not for resuming after a halt notice. Do not steer or wake another orchestrator, or its workspaces, unless the person asks or it is your own sub-orchestrator: that orchestrator is running its own plan. A chat that is not yours returns ownedBy; leave its owner a note_orchestrator instead.',
    {
      ref: z.string(),
      prompt: z.string(),
      force_stop: z.boolean().optional(),
    },
    async ({ ref, prompt, force_stop }) => {
      if (force_stop) {
        const existing = orch.getThread(ref);
        if (existing) {
          orch.stop(ref, { clearQueue: true, notifyParent: false });
        }
      }
      const thread = await orch.send(ref, prompt, {
        followUp: force_stop ? 'steer' : 'join',
      });
      // Another orchestrator's workspace (or a peer orchestrator): say whose, so the caller can note the owner instead.
      const callerId = callerOrchestratorId();
      const ownedBy = callerId
        ? sendToChatOwnedBy(orch.getThreads(true), callerId, thread.id)
        : outside
          ? chatOwnedByOrchestrator(orch.getThreads(true), thread.id)
          : null;
      const ownedByNote = !ownedBy
        ? null
        : callerId
          ? `This chat belongs to ${ownedBy.title}. Next time leave its owner a note (note_orchestrator) unless the user asked you to act on it.`
          : `This chat belongs to ${ownedBy.title}, which may also be steering it. Tell the person, and send it only what they asked for.`;
      return mcpJson({
        id: thread.id,
        status: thread.status,
        queueLength: thread.queue.length,
        forceStopped: Boolean(force_stop),
        ...(ownedBy ? { ownedBy, ownedByNote } : {}),
        ...(thread.externalHost
          ? { heldFor: `A chat in ${thread.externalHost.label} runs this orchestrator. Sideboard holds this message until that chat next calls a Sideboard tool (last seen ${thread.externalHost.lastSeenAt}).` }
          : {}),
      });
    },
  );

  if (shouldRegisterMcpWaitForTurn()) {
  server.tool(
    'wait_for_turn',
    'Wait for a chat\'s current or queued turn. Returns within 45s. taskState: submitted, working, input-required, completed, failed, canceled. stillRunning (submitted or working): text and usage are empty, progress is the live step; call again. blockedReason: why it waits on a person. failed: lastError, and failureClass auth, quota, or refused is not retryable. hint is the next step. Finished: text and usage (tokens, costUsd) are this turn\'s. May return early with events: news from your other chats, delivered here instead of a later turn.',
    {
      ref: z.string(),
      timeoutMs: z.number().optional(),
    },
    async ({ ref, timeoutMs }) => {
      const caller = waitCallerId();
      const thread = await orch.waitForTurn(ref, mcpWaitForTurnTimeoutMs(timeoutMs), {
        resolveIfStillRunning: true,
        until: () => waitInboxReady(caller),
      });
      const events = await orch.takeWaitEvents(caller, { waitingOn: thread.id });
      const result = orch.getTurnResult(thread.id);
      return mcpJson({
        ...waitForTurnToolResult({
          id: thread.id,
          status: result.status,
          taskState: result.taskState,
          text: result.text,
          lastError: result.lastError,
          stillRunning: result.stillRunning,
          progress: result.progress,
          lastActivityAt: result.lastActivityAt,
          usage: result.usage,
          blockedReason: result.blockedReason, blockedSource: result.blockedSource,
        }),
        ...waitEventFields(events),
      });
    },
  );
  }

  server.tool(
    'get_turn_result',
    'The last turn\'s assistant reply and usage, not the full transcript. Same fields as wait_for_turn (taskState, stillRunning, progress, failureClass, blockedReason, hint), without waiting.',
    { ref: z.string() },
    async ({ ref }) => {
      const result = orch.getTurnResult(ref);
      const failureClass =
        result.taskState === 'failed' && result.status !== 'broken'
          ? classifyTurnFailure(result.lastError || result.text)
          : null;
      const hint = mcpWaitTaskHint(result.taskState, result.status, result.blockedReason, failureClass);
      const waiting = Boolean(result.blockedReason) && !result.stillRunning && result.taskState !== 'failed' && result.taskState !== 'canceled';
      return mcpJson({
        ...result,
        failureClass,
        hint,
        incomplete: needsCoordinatorAction(result.taskState) || waiting,
      });
    },
  );

  server.tool(
    'stop_chat',
    'Kill a chat\'s running turn and, unless force=false, clear its queue. Does not archive.',
    {
      ref: z.string(),
      force: z.boolean().optional(),
      reason: z
        .string()
        .optional()
        .describe('Stored on the chat'),
    },
    async ({ ref, force, reason }) => {
      const t = orch.getThread(ref);
      if (!t) {
        return {
          content: [{ type: 'text', text: `Chat not found: ${ref}` }],
          isError: true,
        };
      }
      const clearQueue = force !== false;
      const hadQueued = t.queue.length > 0;
      const stopped = orch.stop(ref, { clearQueue, notifyParent: false, reason });
      return mcpJson({
        id: stopped.id,
        status: stopped.status,
        clearedQueue: clearQueue && hadQueued,
        lastError: stopped.lastError ?? null,
      });
    },
  );

  registerArchiveTools(server, orch);

  server.tool(
    'get_diff',
    'Compact diff summary (capped hunks, paginated)',
    {
      ref: z.string(),
      maxFiles: z.number().optional(),
    },
    async ({ ref, maxFiles }) => {
      const summary = await orch.diffSummary(ref);
      return mcpJson({
        ...summary,
        files: summary.files.slice(0, maxFiles ?? 10),
      });
    },
  );

  server.tool(
    'get_pr_checks',
    'Snapshot of a worktree chat\'s PR checks and merge/review gates; null when there is no PR. Does not wait.',
    { ref: z.string().describe('Worktree chat id') },
    async ({ ref }) => {
      try {
        const checks = await orch.getPrChecks(ref);
        return mcpJson(checks);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text', text: message }], isError: true };
      }
    },
  );

  server.tool(
    'request_review',
    'Start a merge-readiness review of a worktree chat\'s changes in a review chat on that workspace. By default another signed-in agent reviews (Claude → Codex, others → Claude) if installed; Settings → Advanced turns this off. Verdict: Approve, Approve with nits, Request changes, or Needs more information.',
    { ref: z.string().describe('Worktree chat id, not the orchestrator') },
    async ({ ref }) => {
      try {
        const tab = await orch.requestReview(ref, callerOrchestratorId());
        const from = orch.getThread(ref);
        return mcpJson({
          id: tab.id,
          title: tab.title,
          status: tab.status,
          fromThreadId: from?.id ?? ref,
          link: `sideboard://chat/${tab.id}`,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text', text: message }], isError: true };
      }
    },
  );

  server.tool(
    'ask_git',
    'Commit & push, open a draft PR, mark ready for review, resolve conflicts, or merge — sends the git button prompt to the worktree agent. action=ready-for-review only when the person asked. action=merge only when the task or the person says to merge that PR: green CI or a finished turn alone is not a reason, since a merge ships to everyone on the default branch.',
    {
      ref: z.string().describe('Worktree chat id, not the orchestrator'),
      action: z.enum(AGENT_GIT_ACTIONS),
    },
    async ({ ref, action }) => {
      try {
        const thread = await orch.askGit(ref, action);
        return mcpJson({
          id: thread.id,
          status: thread.status,
          queueLength: thread.queue.length,
          action,
          link: `sideboard://chat/${thread.id}`,
        });
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        const message = formatGhLandError(raw);
        return mcpJson(
          {
            error: true,
            action,
            lastError: message,
            hint: /body is too long/i.test(message)
              ? 'Branch is already pushed. send_to_chat so the worktree agent retries with a short body (GitHub: gh pr create --draft --assignee @me -R <slug>; Cursor: origin pr create --draft --push -R <slug>; Entire: entire trail create --title with a short --body). Keep the description short.'
              : undefined,
          },
          true,
        );
      }
    },
  );

  const agentEnum = z.enum(['claude', 'codex', 'opencode', 'brightsy', 'cursor', 'acp']);

  server.tool(
    'list_models',
    'List models per agent. Auto is the default; pin one only with a reason.',
    {
      agent: agentEnum.optional().describe('Omit for all agents'),
    },
    async ({ agent }) => {
      try {
        const catalogs = await listModelsForAgent(agent);
        return mcpJson(catalogs);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text', text: message }], isError: true };
      }
    },
  );

  server.tool(
    'fork_workspace',
    'Fork a worktree chat into a new git worktree and chat, seeded with its transcript. Not for orchestration chats.',
    {
      ref: z.string().describe('Worktree chat id'),
      through_index: z
        .number()
        .optional()
        .describe('Last message index (default all)'),
      agent: agentEnum.optional().describe('Default: source agent'),
      acpHarness: z
        .enum(ACP_HARNESS_ID_VALUES)
        .optional()
        .describe('With agent=acp'),
      model: z
        .string()
        .nullable()
        .optional()
        .describe('Omit for Auto'),
      title: z.string().optional(),
    },
    async ({ ref, through_index, agent, model, title, acpHarness }) => {
      try {
        const source = orch.getThread(ref);
        if (source) await orch.reconcile(source.repoPath, { drainQueues: false });
        const thread = await orch.forkThreadWorktree({
          threadId: ref,
          throughIndex: through_index,
          agent,
          acpHarness,
          model,
          title,
        });
        return mcpJson({
          id: thread.id,
          title: thread.title,
          status: thread.status,
          agent: thread.agent,
          model: thread.model,
          branchName: thread.branchName,
          worktreePath: thread.worktreePath,
          fromThreadId: source?.id ?? ref,
          link: `sideboard://chat/${thread.id}`,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text', text: message }], isError: true };
      }
    },
  );

  server.tool(
    'fork_chat',
    'Add an agent chat on the same workspace, seeded with the transcript, or fork an orchestration chat (claude, cursor, codex, or opencode only). fork_workspace gives a new checkout.',
    {
      ref: z.string().describe('Chat id'),
      through_index: z
        .number()
        .optional()
        .describe('Last message index (default all)'),
      agent: agentEnum.optional().describe('Default: source agent'),
      acpHarness: z
        .enum(ACP_HARNESS_ID_VALUES)
        .optional()
        .describe('With agent=acp'),
      model: z
        .string()
        .nullable()
        .optional()
        .describe('Omit for Auto'),
      title: z.string().optional(),
    },
    async ({ ref, through_index, agent, model, title, acpHarness }) => {
      try {
        const source = orch.getThread(ref);
        if (!source) {
          return {
            content: [{ type: 'text', text: `Chat not found: ${ref}` }],
            isError: true,
          };
        }
        const tab = orch.forkChatTab({
          threadId: source.id,
          throughIndex: through_index,
          agent,
          acpHarness,
          model,
          title,
        });
        return mcpJson({
          id: tab.id,
          title: tab.title,
          status: tab.status,
          agent: tab.agent,
          model: tab.model,
          sourceType: tab.sourceType,
          worktreePath: tab.worktreePath,
          fromThreadId: source.id,
          link: `sideboard://chat/${tab.id}`,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text', text: message }], isError: true };
      }
    },
  );

  server.tool(
    'run_setup',
    'Re-run workspace setup (Sideboard/Conductor settings, .cursor/worktrees.json, or script/setup). New worktrees already run this automatically.',
    { ref: z.string() },
    async ({ ref }) => {
      const result = await orch.runSetup(ref);
      return mcpJson(result);
    },
  );

  server.tool(
    'add_project',
    'Register a git repo as a Sideboard workspace',
    { repoPath: z.string() },
    async ({ repoPath }) => {
      const checked = await checkRepoPath(repoPath, { registered: false });
      if (!checked.ok) return checked.result;
      const ws = await orch.addWorkspace(checked.root);
      return mcpJson(ws);
    },
  );

  server.tool(
    'remove_project',
    'Unregister a Sideboard workspace and archive its chats',
    { repoPath: z.string() },
    async ({ repoPath }) => {
      await orch.removeWorkspace(repoPath);
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  );

  server.tool(
    'fanout',
    'Best-of-n: create one thread per agent with the same prompt (parallel attempts)',
    {
      prompt: z.string(),
      agents: z.array(z.enum(['claude', 'codex', 'opencode', 'brightsy', 'cursor', 'acp'])),
      repoPath: z.string(),
      sourceType: z.enum(['branch', 'pr', 'ticket']).optional(),
      sourceRef: z.string().optional(),
      title: z.string().optional(),
    },
    async (args) => {
      const checked = await checkRepoPath(args.repoPath, { registered: true });
      if (!checked.ok) return checked.result;
      const threads = await orch.bestOfN({ ...args, repoPath: checked.root });
      return mcpJson(
        threads.map((t) => ({
          id: t.id,
          agent: t.agent,
          branchName: t.branchName,
          worktreePath: t.worktreePath,
        })),
      );
    },
  );

  server.tool(
    'list_branches',
    'List git branches of a registered project. unmergedOnly (default true) keeps branches not yet in the default branch.',
    {
      repoPath: z.string(),
      unmergedOnly: z.boolean().optional(),
    },
    async ({ repoPath, unmergedOnly }) => {
      const checked = await checkRepoPath(repoPath, { registered: true });
      if (!checked.ok) return checked.result;
      const root = checked.root;
      const branches = await listBranches(root, {
        unmergedOnly: unmergedOnly !== false,
      });
      return {
        content: [
          {
            type: 'text',
            text: branches.map((b) => `${b.current ? '*' : ' '} ${b.name}`).join('\n'),
          },
        ],
      };
    },
  );

  server.tool(
    'list_prs',
    'List a registered project\'s GitHub PRs.',
    {
      repoPath: z.string(),
      query: z.string().optional().describe('GitHub search tokens'),
      queue: z
        .enum(['review', 'mine', 'approved', 'changes'])
        .optional()
        .describe(
          'review = open non-draft PRs with the project review label (Settings → Projects, default eng-review) and no individual reviewer. mine = review-requested:@me. approved, changes = eng-approved, eng-requested-changes.',
        ),
      state: z
        .enum(['open', 'closed', 'merged', 'all', 'review'])
        .optional()
        .describe('Default open. review is an alias for queue=review.'),
      label: z
        .string()
        .optional()
        .describe(
          'Comma-separated labels, all required',
        ),
      reviewer: z
        .string()
        .optional()
        .describe(
          'me, unassigned (no individual reviewer; team requests do not count), all, or a login',
        ),
      limit: z
        .number()
        .int()
        .positive()
        .max(250)
        .optional()
        .describe('Default 40, max 250'),
    },
    async ({ repoPath, query, queue, state, label, reviewer, limit }) => {
      const checked = await checkRepoPath(repoPath, { registered: true });
      if (!checked.ok) return checked.result;
      const root = checked.root;
      const page = clampMcpIssueLimit(limit);
      const resolved = resolveListPrsOptions({
        query,
        queue,
        state,
        labels: label,
        reviewer,
        limit: page + 1,
        reviewLabel: resolveProjectReviewLabel(loadAppSettings(), root),
      });
      const prs = await listPrs(root, resolved);
      const windowed = applyIssueListWindow(prs, page);
      return mcpJson(
        formatMcpPrList({
          queue: resolved.queue,
          state: resolved.state,
          labels: resolved.labels,
          reviewer: resolved.reviewer,
          query: resolved.query,
          limit: page,
          prs: windowed.items,
          truncated: windowed.truncated,
        }),
      );
    },
  );

  server.tool(
    'get_pr_stack',
    'The PR stack for a worktree chat (`gh stack view`); null when not stacked. Check before ask_git merge on a stacked PR.',
    { ref: z.string() },
    async ({ ref }) => {
      const stack = await orch.getPrStack(ref);
      return mcpJson(stack);
    },
  );

  server.tool(
    'open_pr_stack_layers',
    'Materialize one worktree+thread per stack layer (or a single 1-based layer). Pass a thread ref already on the stack.',
    {
      ref: z.string(),
      layer: z.number().int().positive().optional(),
    },
    async ({ ref, layer }) => {
      const result = await orch.openPrStackLayers(ref, { layer });
      return mcpJson({
        stackNumber: result.stack.stackNumber,
        trunk: result.stack.trunk,
        threads: result.threads.map((t) => ({
          id: t.id,
          title: t.title,
          branchName: t.branchName,
          stackLayer: t.stackLayer,
          worktreePath: t.worktreePath,
          prUrl: t.prUrl,
          link: `sideboard://chat/${t.id}`,
        })),
      });
    },
  );

  server.tool(
    'add_stack_layer',
    'Add a branch on top of the current stack (`gh stack add`) and open a worktree+thread for it.',
    {
      ref: z.string(),
      branchName: z.string(),
      title: z.string().optional(),
    },
    async ({ ref, branchName, title }) => {
      const result = await orch.addStackLayer(ref, branchName, { title });
      return mcpJson({
        id: result.thread.id,
        title: result.thread.title,
        branchName: result.thread.branchName,
        stackLayer: result.thread.stackLayer,
        worktreePath: result.thread.worktreePath,
        link: `sideboard://chat/${result.thread.id}`,
      });
    },
  );

  server.tool(
    'create_pr_stack',
    'Create a new GitHub PR stack with one Sideboard worktree per layer (bottom→top branch names). Requires `gh extension install github/gh-stack`.',
    {
      repoPath: z.string(),
      branches: z.array(z.string()).min(1),
      agent: z.enum(['claude', 'codex', 'opencode', 'brightsy', 'cursor', 'acp']),
      base: z.string().optional(),
      title: z.string().optional(),
    },
    async (args) => {
      const checked = await checkRepoPath(args.repoPath, { registered: true });
      if (!checked.ok) return checked.result;
      const result = await orch.createPrStack({
        repoPath: checked.root,
        branches: args.branches,
        agent: args.agent,
        base: args.base,
        title: args.title,
      });
      return mcpJson({
        stackNumber: result.stack.stackNumber,
        trunk: result.stack.trunk,
        threads: result.threads.map((t) => ({
          id: t.id,
          title: t.title,
          branchName: t.branchName,
          stackLayer: t.stackLayer,
          worktreePath: t.worktreePath,
          link: `sideboard://chat/${t.id}`,
        })),
      });
    },
  );

  server.tool(
    'list_issues',
    'List or search issues from Linear, AbleTime, or GitHub (fallback). Cursor Origin and Entire repos return unavailableReason without Linear or AbleTime.',
    {
      repoPath: z.string(),
      query: z.string().optional().describe('Matches title, identifier, or description'),
      assignee: z
        .string()
        .optional()
        .describe('me (Linear default), unassigned, all, a user id, or a GitHub login'),
      limit: z
        .number()
        .int()
        .positive()
        .max(250)
        .optional()
        .describe('Default 40, max 250'),
      updatedSince: mcpIssueUpdatedSinceSchema,
    },
    async ({ repoPath, query, assignee, limit, updatedSince }) => {
      const checked = await checkRepoPath(repoPath, { registered: true });
      if (!checked.ok) return checked.result;
      const root = checked.root;
      const page = clampMcpIssueLimit(limit);
      const result = await listIssues(root, {
        query,
        assignee,
        limit: page + 1,
        updatedSince,
      });
      return mcpJson(formatListedIssuesForMcp(result, page));
    },
  );
  }

  const tools = registeredMcpTools(server);
  applyToolAnnotations(tools);
  if (externalProfile) {
    externalGates = applyExternalProfile(tools);
    // Card tools only for an app that draws MCP Apps; plan tools when a resumed chat already runs an orchestrator.
    server.server.oninitialized = () => {
      externalGates?.setCards(clientRendersCards(server));
      externalGates?.setOrchestrator(Boolean(outsideOrch?.currentId()));
    };
  }

  return server;
}
