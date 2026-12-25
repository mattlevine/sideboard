import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { presentArtifactResult } from '../agent-rpc/handlers.js';
import { resolveFileRefContent } from '../util/file-ref-node.js';
import { stampPresentedDecision } from '../orchestrator/agent-block.js';
import { PILOT_TOOL_DESCRIPTIONS, PILOT_TOOL_FIELDS } from '../agent-rpc/pilot-tools.js';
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
      `${PILOT_TOOL_DESCRIPTIONS.present_artifact}${outside ? OUTSIDE_SIDEBOARD_DESCRIPTION.artifact : ''}`,
      {
        title: z.string().describe(PILOT_TOOL_FIELDS.title),
        type: z.enum(['html', 'svg', 'markdown', 'react', 'log']),
        content: z.string().describe(PILOT_TOOL_FIELDS.content),
        artifact_id: z.string().optional().describe(PILOT_TOOL_FIELDS.artifactId),
        status: z.enum(['running', 'ok', 'failed', 'idle']).optional(),
        phase: z.string().optional().describe(PILOT_TOOL_FIELDS.phase),
        mode: z.enum(['append', 'replace']).optional().describe(PILOT_TOOL_FIELDS.mode),
        needs_decision: z.boolean().optional().describe(PILOT_TOOL_FIELDS.needsDecision),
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

export const PRESENT_SCHEMA_DESCRIPTION = 'Open a schema-driven table or form in the side column, for records the user will edit or publish.';
export const PRESENT_SCHEMA_FIELDS = {
  title: z.string(),
  mode: z
    .enum(['table', 'form'])
    .optional()
    .describe('Default form when a record is given'),
  datasource: z
    .enum(['brightsy', 'inline'])
    .optional()
    .describe('inline: resource and records. brightsy: resource_id, with the user’s Brightsy login'),
  resource_id: z
    .string()
    .optional()
    .describe('Brightsy record type UUID or resource id'),
  record_id: z.string().optional().describe('Record to open in form mode'),
  resource: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Inline { id, title, schema (JSON Schema), schemaUi?, slug? }'),
  record: z.record(z.string(), z.unknown()).optional().describe('Inline { id, data, published_at? }'),
  records: z.array(z.record(z.string(), z.unknown())).optional().describe('Inline records'),
  pane_id: z.string().optional().describe('Stable pane id'),
  needs_decision: z
    .boolean()
    .optional()
    .describe(
      'True when the person must submit it before you continue; stop and wait. Include schema properties and the record.',
    ),
};

export const PRESENT_FILES_DESCRIPTION = 'Open Sideboard’s Files pane to browse, upload, and pick files.';
export const PRESENT_FILES_FIELDS = {
  title: z.string().optional().describe('Default Files'),
  datasource: z
    .enum(['brightsy', 'memory'])
    .optional()
    .describe('brightsy (default; account storage, needs login) or memory (session demo)'),
  path: z.string().optional().describe('Initial folder'),
  pane_id: z.string().optional().describe('Reuse to update the same pane'),
};

/** Schema form or table. needs_decision is what puts the form on the Needs you list. */
export function registerPresentSchemaTool(
  server: McpServer,
  outside: boolean = outsideSideboardChat(),
): void {
  server.tool(
    'present_schema',
    PRESENT_SCHEMA_DESCRIPTION,
    PRESENT_SCHEMA_FIELDS,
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
    `Ask the user 1–4 multiple-choice questions, 2–6 options each (Sideboard adds Other). Call only when work is blocked on choosing among a few concrete options, then stop and wait. In a workspace chat it also wakes the orchestrator that owns it.${outside ? OUTSIDE_SIDEBOARD_DESCRIPTION.question : ''}`,
    {
      questions: z
        .array(
          z.object({
            question: z.string().describe('Full question, ending with ?'),
            header: z.string().max(24).optional().describe('Short label above the question'),
            multiSelect: z.boolean().optional(),
            options: z
              .array(
                z.object({
                  label: z.string(),
                  description: z.string().optional().describe('What this option means'),
                }),
              )
              .min(2)
              .max(6),
          }),
        )
        .min(1)
        .max(4),
      forPerson: z.boolean().optional().describe('Only the person can answer; orchestrators leave it.'),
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
