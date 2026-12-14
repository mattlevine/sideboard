import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  assertCallerOwnsSubject,
  clearOrderDependency,
  defaultOrderSubject,
  executeOrderPlan,
  orderEdgeTouches,
  formatOrderPlace,
  formatOrderText,
  formatWaterfallHtml,
  showPlanDocuments,
  showPlanMessage,
  getOrderPlan,
  listWaterfall,
  listOrderRows,
  setOrderPlan,
  orderSnapshotFromThread,
  parseOrderGate,
  parseOrderHold,
  parseOrderKind,
  satisfyOrderDependency,
  setOrderDependency,
  type OrderTarget,
} from '../order/order.js';
import { sideboardMcpProfile, SIDEBOARD_THREAD_ID_ENV } from './profile.js';
import { mcpJson } from './issue-list.js';
import { readThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import { readPlanFile } from '../plan/plan-file.js';
import type { Thread } from '../types/thread.js';

const kindSchema = z.enum(['pr', 'issue', 'workspace', 'orchestration']);

function callerThread() {
  const id = process.env[SIDEBOARD_THREAD_ID_ENV]?.trim();
  if (!id) return null;
  return readThread(id);
}

/** Implementation plan for a checkout. Orchestration chats do not have one. */
function readCheckoutPlan(caller: Thread | null): string | null {
  if (!caller) return null;
  if (caller.sourceType === 'orchestration' || caller.repoPath === GLOBAL_WORKSPACE_ID) return null;
  const root = caller.worktreePath?.trim();
  if (!root) return null;
  return readPlanFile(root);
}

/** Orchestration chat that owns the plan. A worktree uses its parent orchestrator. */
function orchestrationOwnerId(worktree: boolean): string {
  const caller = callerThread();
  if (!caller) {
    throw new Error(
      worktree
        ? 'No worktree chat is bound to this tool.'
        : 'No orchestration chat is bound to this tool.',
    );
  }
  if (!worktree) return caller.id;
  let current = caller.parentThreadId?.trim() || '';
  const seen = new Set<string>([caller.id]);
  for (let hop = 0; hop < 6 && current && !seen.has(current); hop++) {
    seen.add(current);
    const row = readThread(current);
    if (!row) break;
    if (row.sourceType === 'orchestration' || row.repoPath === GLOBAL_WORKSPACE_ID) return row.id;
    current = row.parentThreadId?.trim() || '';
  }
  throw new Error('This checkout is not connected to an orchestration chat.');
}

function targetFrom(
  kind: string,
  ref: string,
  repoPath?: string,
  label?: string,
): OrderTarget {
  return {
    kind: parseOrderKind(kind),
    ref: ref.trim(),
    ...(repoPath?.trim() ? { repoPath: repoPath.trim() } : {}),
    ...(label?.trim() ? { label: label.trim() } : {}),
  };
}

export function registerOrderTools(server: McpServer): void {
  const worktree = sideboardMcpProfile() === 'worktree';

  server.tool(
    'list_order',
    worktree
      ? 'Read where this checkout sits in its orchestrator\'s plan: what it waits on, what is clear, and what it blocks.'
      : 'Read this chat\'s plan as text.',
    {},
    async () => {
      try {
        const owner = orchestrationOwnerId(worktree);
        const plan = getOrderPlan(owner);
        const caller = callerThread();
        if (!plan) {
          const text = worktree
            ? 'This checkout\'s orchestrator has no plan yet.'
            : 'This chat has no plan. set_plan drafts one. Then show_plan so the user sees it.';
          return { content: [{ type: 'text' as const, text }] };
        }
        const rows = listOrderRows(plan.id);
        const place =
          worktree && caller ? `${formatOrderPlace(rows, orderSnapshotFromThread(caller))}\n\n` : '';
        return {
          content: [{ type: 'text' as const, text: `${place}${formatOrderText(rows, plan)}` }],
        };
      } catch (err) {
        return mcpJson({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  server.tool(
    'set_dependency',
    worktree
      ? 'Add a step this checkout waits on. Omit subject for this checkout: hold=merge holds its PR, hold=start on a ticket holds its issue. A step for another checkout is refused. An existing step is returned with created false.'
      : 'Add a step to this chat\'s plan: subject is held until waitsOn reaches gate. An existing step is returned with created false.',
    {
      waitsOnKind: kindSchema.describe('What must happen first'),
      waitsOnRef: z
        .string()
        .describe('PR number (12), issue id (ENG-4), or workspace chat id / worktree path'),
      waitsOnRepoPath: z
        .string()
        .optional()
        .describe('Project path, when the number is in more than one project'),
      waitsOnLabel: z.string().optional().describe('Planner label'),
      gate: z
        .enum(['in-main', 'in-prod'])
        .describe('in-main: merged to the default branch. in-prod: deployed, marked by satisfy_dependency'),
      hold: z
        .enum(['start', 'merge'])
        .describe('start: subject cannot begin. merge: subject cannot merge'),
      subjectKind: kindSchema
        .optional()
        .describe('What is held. Required from orchestration.'),
      subjectRef: z.string().optional().describe('PR number, issue id, or workspace ref'),
      subjectRepoPath: z.string().optional(),
      subjectLabel: z.string().optional(),
      note: z.string().optional().describe('Why this order matters'),
      check: z
        .string()
        .optional()
        .describe(
          'command: must exit 0 in the subject worktree. review-tab: optional outcome to match (Approve, Approve with nits, Request changes, Needs more information).',
        ),
      checkKind: z
        .enum(['command', 'ci-green', 'review-tab'])
        .optional()
        .describe(
          'Runs once the gate is met; execute_plan stops when it fails. command runs check. ci-green: subject PR CI is green. review-tab: the subject\'s review chat approves or matches check.',
        ),
      checkDifferentHarness: z
        .boolean()
        .optional()
        .describe(
          'review-tab: the approver must use a different agent harness than the subject\'s writer.',
        ),
    },
    async (args) => {
      try {
        const hasKind = Boolean(args.subjectKind);
        const hasRef = Boolean(args.subjectRef?.trim());
        if (hasKind !== hasRef) {
          throw new Error('Pass subjectKind and subjectRef together, or omit both on a worktree.');
        }
        const caller = callerThread();
        let subject: OrderTarget;
        const hold = parseOrderHold(args.hold);
        if (!hasKind) {
          if (!worktree) {
            throw new Error(
              'Pass subjectKind and subjectRef. A worktree agent can omit them to mean this checkout.',
            );
          }
          if (!caller) throw new Error('No worktree chat is bound to this tool.');
          subject = defaultOrderSubject(orderSnapshotFromThread(caller), hold);
        } else {
          subject = targetFrom(
            args.subjectKind!,
            args.subjectRef!,
            args.subjectRepoPath,
            args.subjectLabel,
          );
          if (worktree) {
            if (!caller) throw new Error('No worktree chat is bound to this tool.');
            assertCallerOwnsSubject(orderSnapshotFromThread(caller), subject);
          }
        }
        const result = setOrderDependency({
          waitsOn: targetFrom(
            args.waitsOnKind,
            args.waitsOnRef,
            args.waitsOnRepoPath,
            args.waitsOnLabel,
          ),
          gate: parseOrderGate(args.gate),
          subject,
          hold,
          check: args.check,
          checkKind: args.checkKind,
          checkDifferentHarness: args.checkDifferentHarness,
          note: args.note,
          createdByThreadId: caller?.id ?? null,
          ownerThreadId: orchestrationOwnerId(worktree),
        });
        return mcpJson({
          created: result.created,
          id: result.edge.id,
          gate: result.edge.gate,
          hold: result.edge.hold,
          waitsOn: result.edge.waitsOn,
          subject: result.edge.subject,
          ...(result.edge.check ? { check: result.edge.check } : {}),
          ...(result.edge.checkKind ? { checkKind: result.edge.checkKind } : {}),
          ...(result.edge.checkDifferentHarness
            ? { checkDifferentHarness: true }
            : {}),
        });
      } catch (err) {
        return mcpJson({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  if (!worktree) {
    server.tool(
      'set_plan',
      'Create or retitle this chat\'s plan. It stays draft, with no step started, until execute_plan. A step may loop back to an earlier one.',
      {
        title: z.string().describe('Plan name'),
        summary: z.string().optional().describe('One or two sentences'),
        goal: z.string().optional().describe('Outcome the steps aim for'),
        spendLimitUsd: z
          .number()
          .positive()
          .nullable()
          .optional()
          .describe('USD cap on this chat\'s recorded costUsd. null clears.'),
        tokenBudget: z
          .number()
          .int()
          .positive()
          .nullable()
          .optional()
          .describe('Token cap for this chat (input+output+cache). null clears.'),
      },
      async ({ title, summary, goal, spendLimitUsd, tokenBudget }) => {
        try {
          const plan = setOrderPlan({
            title,
            summary,
            goal,
            spendLimitUsd,
            tokenBudget,
            ownerThreadId: orchestrationOwnerId(false),
          });
          return mcpJson({ ok: true, ...plan });
        } catch (err) {
          return mcpJson({ error: err instanceof Error ? err.message : String(err) }, true);
        }
      },
    );

    server.tool(
      'execute_plan',
      'Mark the plan active. Returns start (open or continue), waiting (hold=start unmet), and mergeHeld (may proceed, do not merge). Stops and reports without starting anything when a met gate\'s check fails or this chat\'s usage is at its spend or token cap. Does not create workspaces.',
      {
        agreed: z
          .literal(true)
          .describe('True only after the user has seen the plan and said to run it'),
      },
      async () => {
        try {
          const result = await executeOrderPlan(orchestrationOwnerId(false));
          const brief = (row: (typeof result.start)[number]) => ({
            kind: row.target.kind,
            ref: row.target.ref,
            ...(row.target.repoPath ? { repoPath: row.target.repoPath } : {}),
            label: row.label,
            detail: row.detail,
          });
          return mcpJson({
            ok: true,
            status: result.plan.status,
            title: result.plan.title,
            start: result.start.map(brief),
            waiting: result.waiting.map(brief),
            mergeHeld: result.mergeHeld.map(brief),
            message:
              'Plan is active. Start every step in start with create_workspace (kind pr or issue; pass repoPath when set) or send_to_chat (kind workspace or orchestration). create_workspace returns a checkout that already exists. Leave waiting alone. Steps in mergeHeld can proceed; do not merge them. Merge only if the user asked.',
          });
        } catch (err) {
          return mcpJson({ error: err instanceof Error ? err.message : String(err) }, true);
        }
      },
    );
  }

  server.tool(
    'show_plan',
    worktree
      ? 'Open this checkout\'s plans in the side column: the orchestration diagram with this checkout marked, and its plan.md when the file exists. Read-only.'
      : 'Open this chat\'s plan diagram in the side column. Read-only.',
    {},
    async () => {
      const caller = callerThread();
      let diagramHtml: string | null = null;
      let diagramTitle = 'Planner';
      let diagramError: string | null = null;
      try {
        const owner = orchestrationOwnerId(worktree);
        const plan = getOrderPlan(owner);
        diagramTitle = plan?.title || 'Planner';
        diagramHtml = formatWaterfallHtml(plan ? listWaterfall(plan.id) : [], {
          plan,
          you: caller ? orderSnapshotFromThread(caller) : null,
        });
      } catch (err) {
        diagramError = err instanceof Error ? err.message : String(err);
      }
      const artifacts = showPlanDocuments({
        diagramTitle,
        diagramHtml,
        checkoutMarkdown: readCheckoutPlan(caller),
      });
      if (!artifacts.length) {
        return mcpJson({ error: diagramError || 'Nothing to show.' }, true);
      }
      const primary = artifacts.find((doc) => doc.artifact_id === 'plan') ?? artifacts[0]!;
      return mcpJson({
        ok: true,
        title: primary.title,
        type: primary.type,
        artifact_id: primary.artifact_id,
        content: primary.content,
        artifacts,
        message: showPlanMessage(artifacts, worktree),
      });
    },
  );

  server.tool(
    'clear_dependency',
    worktree
      ? 'Remove a planner step this checkout is part of.'
      : 'Remove one planner step.',
    { id: z.string().describe('Step id from list_order') },
    async ({ id }) => {
      try {
        const caller = callerThread();
        clearOrderDependency(
          id,
          worktree && caller ? orderSnapshotFromThread(caller) : null,
          orchestrationOwnerId(worktree),
        );
        return mcpJson({ ok: true, id });
      } catch (err) {
        return mcpJson({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  server.tool(
    'satisfy_dependency',
    'Mark a gate met, for a PR in production (Sideboard cannot see deploys). in-main clears on its own once the PR merges. One mark covers every step on that gate. satisfied=false undoes a manual mark.',
    {
      id: z.string().describe('Step id from list_order'),
      satisfied: z.boolean().optional().describe('Default true'),
    },
    async ({ id, satisfied }) => {
      try {
        const owner = orchestrationOwnerId(worktree);
        const plan = getOrderPlan(owner);
        if (!plan) throw new Error('set_plan first. This chat has no plan yet.');
        const rows = listOrderRows(plan.id);
        const hit = rows.find((row) => row.id === id || (id.length >= 8 && row.id.startsWith(id)));
        if (!hit) throw new Error('That step is on another orchestration chat\'s plan.');
        const caller = callerThread();
        if (worktree && caller && !orderEdgeTouches(hit, orderSnapshotFromThread(caller))) {
          throw new Error('This checkout can only change a step it is part of.');
        }
        const edge = satisfyOrderDependency(id, satisfied !== false);
        return mcpJson({
          ok: true,
          id: edge.id,
          satisfied: satisfied !== false,
          gate: edge.gate,
          waitsOn: edge.waitsOn,
        });
      } catch (err) {
        return mcpJson({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );
}
