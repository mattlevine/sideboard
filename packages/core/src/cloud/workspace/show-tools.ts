import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PILOT_TOOL_DESCRIPTIONS, PILOT_TOOL_FIELDS } from '../../agent-rpc/pilot-tools.js';
import { PRESENT_FILES_FIELDS, PRESENT_SCHEMA_DESCRIPTION, PRESENT_SCHEMA_FIELDS } from '../../mcp/present-tools.js';
import { cloudDocOf, shortHash, type CloudDoc, type CloudDocRef, type CloudNote } from '../cloud-docs.js';
import { askQuestions, questionAsk, type TurnAskContext } from './turn-asks.js';

/**
 * The tools that show the person something, as a cloud agent has them
 * (docs/system/self-hosted-cloud.md §26.1). The document is the call itself, in
 * the transcript their devices read; a small entry says it is there. A note for
 * the orchestrator is journaled too, and starts nothing on the Mac.
 */

export type CloudShown = { presented: CloudDocRef } | { note: CloudNote };
export type CloudShowContext = TurnAskContext & { show(shown: CloudShown): void };

/** The Files pane is the Mac's, on the person's own account storage, which the workspace cannot reach. */
const CLOUD_FILES_DESCRIPTION = 'Offer to open Sideboard’s Files pane at a folder of the person’s account storage, on their Mac. You are not told what they pick or upload.';

/** A workspace event's body is small: a note longer than this is cut. */
const NOTE_JSON_CHARS = 3000;

const text = (value: string, isError = false) => ({ content: [{ type: 'text' as const, text: value }], ...(isError ? { isError: true } : {}) });
const json = (value: unknown) => text(JSON.stringify(value));

const newPane = (prefix: string) => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

/** Waits for a signed answer, as ask_user does. */
async function decide(ctx: CloudShowContext, header: string, question: string, options: [string, string], signal: AbortSignal) {
  const content = questionAsk({ questions: [{ question, header, options: options.map((label) => ({ label })) }] })!;
  const answered = await askQuestions(ctx, content, signal);
  return answered.ok ? text(`The person answered: ${answered.values.join(', ')}`) : text(answered.message);
}

function shown(ctx: CloudShowContext, tool: string, input: Record<string, unknown>): CloudDoc | null {
  const doc = cloudDocOf(tool, input);
  if (doc) ctx.show({ presented: { id: doc.id, kind: doc.kind, title: doc.title } });
  return doc;
}

export function registerCloudShowTools(server: McpServer, ctx: CloudShowContext): void {
  server.registerTool(
    'present_artifact',
    {
      description: PILOT_TOOL_DESCRIPTIONS.present_artifact,
      inputSchema: {
        title: z.string().describe(PILOT_TOOL_FIELDS.title),
        type: z.enum(['html', 'svg', 'markdown', 'react', 'log']),
        content: z.string().describe(PILOT_TOOL_FIELDS.content),
        artifact_id: z.string().optional().describe(PILOT_TOOL_FIELDS.artifactId),
        status: z.enum(['running', 'ok', 'failed', 'idle']).optional(),
        phase: z.string().optional().describe(PILOT_TOOL_FIELDS.phase),
        mode: z.enum(['append', 'replace']).optional().describe(PILOT_TOOL_FIELDS.mode),
        needs_decision: z.boolean().optional().describe(PILOT_TOOL_FIELDS.needsDecision),
      },
    },
    async (args, extra) => {
      // The Mac would read a `$file:` path from its own disk. A cloud chat's content is what it sends, never a path.
      if (args.content.trim().startsWith('$file:')) return text('A cloud chat cannot present a file by path. Put the content itself in `content`.', true);
      const doc = shown(ctx, 'present_artifact', args);
      if (!doc) return text('An artifact needs a title and content.', true);
      if (args.needs_decision) return decide(ctx, 'Artifact', `Acknowledge “${doc.title}”?`, ['Acknowledge', 'Not yet'], extra.signal);
      return json({ ok: true, artifact_id: args.artifact_id?.trim() || newPane('artifact'), title: args.title, type: args.type, message: 'Artifact accepted. The person can open it on their Mac and phone.' });
    },
  );
  server.registerTool('present_schema', { description: PRESENT_SCHEMA_DESCRIPTION, inputSchema: PRESENT_SCHEMA_FIELDS }, async (args, extra) => {
    const doc = shown(ctx, 'present_schema', args);
    if (!doc) return text('A schema pane needs a title.', true);
    if (args.needs_decision) return decide(ctx, 'Form', `Submit “${doc.title}”? Or write what to change.\n\n${doc.content}`, ['Submit', 'Don’t submit'], extra.signal);
    return json({ ok: true, pane_id: args.pane_id?.trim() || newPane('schema'), title: args.title, message: 'Schema pane accepted. The person can read it on their Mac and phone.' });
  });
  server.registerTool('present_files', { description: CLOUD_FILES_DESCRIPTION, inputSchema: PRESENT_FILES_FIELDS }, async (args) => {
    shown(ctx, 'present_files', args);
    return json({ ok: true, pane_id: args.pane_id?.trim() || newPane('files'), title: args.title?.trim() || 'Files', message: 'The person can open their Files pane at that folder on their Mac, once it is on. Their phone has no Files pane, so name the folder in your reply too. Nothing they pick or upload is sent to you.' });
  });
  server.registerTool(
    'notify_orchestrator',
    {
      description: 'Send the parent orchestrator a short status. From a cloud chat it is read with the orchestrator’s next turn.',
      inputSchema: {
        message: z.string().min(1).max(1500).describe('What it should know'),
        reason: z.enum(['input-required', 'blocked']).optional().describe('blocked (default): you need the orchestrator, not the person. input-required: you wait on the user (ask them with ask_user; this note does not).'),
      },
    },
    async (args) => {
      const reason = args.reason ?? 'blocked';
      let message = args.message;
      while (JSON.stringify(message).length > NOTE_JSON_CHARS) message = message.slice(0, Math.floor(message.length * 0.8));
      ctx.show({ note: { id: shortHash(`${reason}\n${message}`), reason, message } });
      return json({ ok: true, reason, message: 'Noted. The person sees it now; your orchestrator reads it with its next turn and is not woken.' });
    },
  );
}
