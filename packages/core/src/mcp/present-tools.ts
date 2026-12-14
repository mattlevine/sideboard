import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { presentArtifactResult } from '../agent-rpc/handlers.js';
import { resolveFileRefContent } from '../util/file-ref-node.js';
import { stampPresentedDecision } from '../orchestrator/agent-block.js';
import { NEEDS_DECISION_HINT } from '../types/agent-block.js';
import { mcpJson } from './issue-list.js';
import { SIDEBOARD_THREAD_ID_ENV } from './profile.js';
import {
  attachSideboardCard,
  clientRendersCards,
  OUTSIDE_SIDEBOARD_DESCRIPTION,
  OUTSIDE_SIDEBOARD_TEXT,
  outsideSideboardChat,
} from './cards/index.js';

/** Side-column documents. needs_decision is what puts one on the Needs you list. */
export function registerPresentArtifactTool(
  server: McpServer,
  catalog: Set<string>,
  outside: boolean = outsideSideboardChat(),
): void {
  if (catalog.has('present_artifact')) {
    const tool = server.tool(
      'present_artifact',
      `Show a document or live log in Sideboard’s side column. For html/svg/markdown/react, pass the FULL document and do not also fence that same body in chat. For type=log, pass only NEW lines (same artifact_id appends). Prefer type=log for long-running job output — do not resend HTML. type=react is a single default-export component (JSX/TSX); only react/react-dom imports. ${NEEDS_DECISION_HINT}${outside ? OUTSIDE_SIDEBOARD_DESCRIPTION.artifact : ''}`,
      {
        title: z.string().describe('Short title shown in the artifact pane header'),
        type: z
          .enum(['html', 'svg', 'markdown', 'react', 'log'])
          .describe(
            'html/svg/markdown/react replace the pane. log appends.',
          ),
        content: z
          .string()
          .describe(
            'html/svg/markdown/react: full document. log: only the new lines since the last call (empty is ok for a status-only update).',
          ),
        artifact_id: z
          .string()
          .optional()
          .describe('Stable id. Required for type=log so later calls append to the same pane.'),
        status: z
          .enum(['running', 'ok', 'failed', 'idle'])
          .optional()
          .describe('Log header pill: running (working), ok (done), failed, idle'),
        phase: z.string().optional().describe('Log subtitle (Signing, Notarizing, …)'),
        mode: z
          .enum(['append', 'replace'])
          .optional()
          .describe('log only: append (default) or replace the buffer'),
        needs_decision: z
          .boolean()
          .optional()
          .describe(
            'True when the person must acknowledge this document before you continue.',
          ),
      },
      async ({ title, type, content, artifact_id, status, phase, mode, needs_decision }) => {
        // Desktop opens the pane from tool_use input. Do not echo `content` —
        // it would double the document in the model's context.
        // Resolve whole-string `$file:/abs` refs so Needs you / phone get the document.
        const resolvedContent = resolveFileRefContent(content);
        const result = presentArtifactResult({ title, type, artifact_id, status, phase, mode });
        if (outside) {
          // No side column to open. Say what the person actually saw.
          // needs_decision cannot reach Needs you without a calling chat.
          result.message =
            (clientRendersCards(server)
              ? OUTSIDE_SIDEBOARD_TEXT.artifactCard
              : OUTSIDE_SIDEBOARD_TEXT.artifactNone) +
            (needs_decision ? OUTSIDE_SIDEBOARD_TEXT.decisionNote : '');
          return mcpJson(result);
        }
        if (needs_decision) {
          stampPresentedDecision(process.env[SIDEBOARD_THREAD_ID_ENV]?.trim(), 'artifact', {
            needs_decision: true,
            title,
            type,
            content: resolvedContent,
            artifact_id: result.artifact_id,
          });
          result.message =
            'Artifact accepted. It is on the Needs you list until the person acknowledges it. Stop and wait.';
        }
        return mcpJson(result);
      },
    );
    if (outside) attachSideboardCard(tool, 'artifact');
  }
}

/** Schema form or table. needs_decision is what puts the form on the Needs you list. */
export function registerPresentSchemaTool(
  server: McpServer,
  outside: boolean = outsideSideboardChat(),
): void {
  server.tool(
    'present_schema',
    `Open Sideboard’s schema-driven side column (filterable table and/or form) when the user needs to filter, edit, publish, or persist records. Do not call this just to re-display rows you already wrote as a markdown table. If the user asks for an editable / interactive table, call this even if chat already showed those rows. Pass JSON Schema + optional schemaUi. Prefer datasource=inline with embedded resource/records. Use datasource=brightsy with resource_id only when the user is logged into Brightsy. ${NEEDS_DECISION_HINT}`,
    {
      title: z.string().describe('Pane title'),
      mode: z
        .enum(['table', 'form'])
        .optional()
        .describe('table = list/filter records; form = edit one record'),
      datasource: z
        .enum(['brightsy', 'inline'])
        .optional()
        .describe('brightsy resolves via login; inline uses embedded resource/records'),
      resource_id: z
        .string()
        .optional()
        .describe('Brightsy record type UUID (or generic resource id)'),
      record_id: z.string().optional().describe('Record id when opening form mode'),
      resource: z
        .record(z.unknown())
        .optional()
        .describe('Inline { id, title, schema, schemaUi?, slug? }'),
      record: z.record(z.unknown()).optional().describe('Inline record { id, data, published_at? }'),
      records: z
        .array(z.record(z.unknown()))
        .optional()
        .describe('Inline records for table mode'),
      pane_id: z.string().optional().describe('Stable pane id across updates'),
      needs_decision: z
        .boolean()
        .optional()
        .describe(
          'True when the person must submit this form before you continue. Include schema properties and the current record so the phone can show the fields.',
        ),
    },
    async (args) => {
      const id =
        args.pane_id?.trim() ||
        `schema_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      // Only a calling Sideboard chat has a Needs you list (same rule as present_artifact).
      if (args.needs_decision && !outside) {
        stampPresentedDecision(process.env[SIDEBOARD_THREAD_ID_ENV]?.trim(), 'schema', {
          needs_decision: true,
          title: args.title,
          mode: args.mode,
          datasource: args.datasource,
          resource_id: args.resource_id,
          record_id: args.record_id,
          resource: args.resource,
          record: args.record,
          records: args.records,
          pane_id: id,
        });
      }
      const payload = {
        ok: true,
        pane_id: id,
        title: args.title,
        mode: args.mode ?? (args.record_id || args.record ? 'form' : 'table'),
        datasource: args.datasource ?? (args.resource ? 'inline' : 'brightsy'),
        resource_id: args.resource_id,
        record_id: args.record_id,
        message: outside
          ? OUTSIDE_SIDEBOARD_TEXT.paneNone + (args.needs_decision ? OUTSIDE_SIDEBOARD_TEXT.decisionNote : '')
          : args.needs_decision
          ? 'Schema pane accepted. It is on the Needs you list until the person submits the form. Stop and wait.'
          : 'Schema pane accepted. Sideboard desktop opens the CMS column beside chat.',
      };
      return mcpJson(payload);
    },
  );
}

export type AskUserQuestion = {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: Array<{ label: string; description?: string }>;
  /** ask_user forPerson: the person answers, not the worker's orchestrator. */
  forPerson?: boolean;
};

/**
 * Multiple-choice question. In a Sideboard chat the composer shows it and
 * `onAsked` stamps Needs you and wakes the parent. With no calling Sideboard
 * chat, `onAsked` never runs: there is no composer, and a cwd guess could mark
 * another chat as blocked. The result says whether a card showed the question.
 */
export function registerAskUserTool(
  server: McpServer,
  opts: { outside?: boolean; onAsked: (questions: AskUserQuestion[]) => Promise<void> },
): void {
  const outside = opts.outside ?? outsideSideboardChat();
  const tool = server.tool(
    'ask_user',
    `Ask the user a clarifying multiple-choice question in Sideboard’s composer. Call only when work is blocked on choosing among a few concrete options (approach fork, which API, auth vs cookies). Do not call for greetings, check-ins, “hello”, open-ended how-can-I-help, to invent a menu of possible next tasks, or after a review — reply in chat instead. If one option is the obvious default, proceed without asking. Before calling, write a short chat message explaining the decision and what each option means. Include a description on every option. After calling, stop and wait for answers. In a workspace chat it also wakes the orchestrator that owns it, so do not also call notify_orchestrator for the same question. Not for “is the plan ready?”.${outside ? OUTSIDE_SIDEBOARD_DESCRIPTION.question : ''}`,
    {
      questions: z
        .array(
          z.object({
            question: z.string().describe('Full question text ending with ?'),
            header: z.string().max(24).optional().describe('Short label shown above the question'),
            multiSelect: z.boolean().optional().describe('Allow selecting multiple options'),
            options: z
              .array(
                z.object({
                  label: z.string(),
                  description: z
                    .string()
                    .optional()
                    .describe('What this option means / when to choose it (strongly preferred)'),
                }),
              )
              .min(2)
              .max(6)
              .describe('2–6 choices (Sideboard also offers Other)'),
          }),
        )
        .min(1)
        .max(4)
        .describe('1–4 questions'),
      forPerson: z.boolean().optional().describe('Only the person can answer (their preference); orchestrators leave it.'),
    },
    async ({ questions: asked, forPerson }) => {
      // answer_ask reads the flag from each stamped question.
      const questions = forPerson ? asked.map((q) => ({ ...q, forPerson: true })) : asked;
      if (outside) {
        return mcpJson({
          ok: true,
          questions,
          message: clientRendersCards(server)
            ? OUTSIDE_SIDEBOARD_TEXT.questionCard
            : OUTSIDE_SIDEBOARD_TEXT.questionNone,
        });
      }
      await opts.onAsked(questions);
      return mcpJson({
        ok: true,
        questions,
        message:
          'Questions shown in Sideboard’s composer. Wait for the user’s next message with their answers before continuing.',
      });
    },
  );
  if (outside) attachSideboardCard(tool, 'question');
}
