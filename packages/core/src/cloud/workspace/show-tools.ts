import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PILOT_TOOL_DESCRIPTIONS, PILOT_TOOL_FIELDS } from '../../agent-rpc/pilot-tools.js';
import { PRESENT_SCHEMA_DESCRIPTION, PRESENT_SCHEMA_FIELDS } from '../../mcp/present-tools.js';
import { cloudDocOf, cloudNoteOf, rowDocId, type CloudDoc, type CloudRowDoc, type CloudRowNote } from '../cloud-docs.js';
import { SHOWN_BYTES } from './transcript-page.js';
import { askQuestions, questionAsk, type TurnAskContext } from './turn-asks.js';

/**
 * The tools that show the person something, as a cloud agent has them
 * (docs/system/self-hosted-cloud.md §26.1). The document, or the note, is the
 * call itself, in the transcript their devices read. The journal is told an id
 * only, so no title or text of it outlives the chat there. A note starts
 * nothing on the Mac.
 */

export type CloudShown = { presented: CloudRowDoc } | { note: CloudRowNote };
export type CloudShowContext = TurnAskContext & {
  show(shown: CloudShown): void;
  /** The bytes this turn's documents and notes take so far, adding `bytes` when the whole still fits `max`. */
  take(bytes: number, max: number): { ok: boolean; used: number };
};

const text = (value: string, isError = false) => ({ content: [{ type: 'text' as const, text: value }], ...(isError ? { isError: true } : {}) });
const json = (value: unknown) => text(JSON.stringify(value));

/** The id an update passes back: the part after the kind. */
const idOf = (doc: CloudDoc) => doc.id.slice(doc.id.indexOf(':') + 1);

/**
 * Waits for a signed answer, as ask_user does. The question names no title and
 * quotes nothing: an ask is journaled on the cloud host.
 */
async function decide(ctx: CloudShowContext, header: string, question: string, options: [string, string], id: string, signal: AbortSignal) {
  const content = questionAsk({ questions: [{ question, header, options: options.map((label) => ({ label })) }] })!;
  const answered = await askQuestions(ctx, content, signal);
  return answered.ok ? text(`The person answered: ${answered.values.join(', ')} (${id})`) : text(answered.message);
}

/** Room for a call's name, id and result beside its input in the transcript. */
const CALL_BYTES = 1024;
const kb = (bytes: number) => `${Math.ceil(bytes / 1024)} KB`;

/** Why this call cannot be shown whole; null when it fits what is left of the turn's share of a page. */
function tooLarge(ctx: CloudShowContext, input: Record<string, unknown>): string | null {
  const size = Buffer.byteLength(JSON.stringify(input)) + CALL_BYTES;
  const { ok, used } = ctx.take(size, SHOWN_BYTES);
  if (ok) return null;
  const before = used ? ` and this turn has already used ${kb(used)}` : '';
  return `Too large to show: one turn’s documents and notes may add up to ${kb(SHOWN_BYTES)}, so that every device reads them whole. This one takes ${kb(size)}${before}. Nothing was shown. Make it smaller, or show it in your next turn.`;
}

/** Journal the document's id. A string says why nothing was shown; null that the call describes none. */
function shown(ctx: CloudShowContext, tool: string, input: Record<string, unknown>): CloudDoc | string | null {
  const doc = cloudDocOf(tool, input);
  if (!doc) return null;
  const refused = tooLarge(ctx, input);
  if (refused) return refused;
  ctx.show({ presented: { id: rowDocId(doc.id), kind: doc.kind } });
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
      if (typeof doc === 'string') return text(doc, true);
      if (args.needs_decision) return decide(ctx, 'Artifact', 'Acknowledge the artifact this chat just presented? Open it from the chat first.', ['Acknowledge', 'Not yet'], `artifact_id: ${idOf(doc)}`, extra.signal);
      return json({ ok: true, artifact_id: idOf(doc), title: args.title, type: args.type, message: 'Artifact accepted. The person can open it on their Mac and phone.' });
    },
  );
  server.registerTool('present_schema', { description: PRESENT_SCHEMA_DESCRIPTION, inputSchema: PRESENT_SCHEMA_FIELDS }, async (args, extra) => {
    const doc = shown(ctx, 'present_schema', args);
    if (!doc) return text('A cloud chat shows only what the call carries: pass a `title`, `resource` with `schema.properties`, and `record` or `records`. A Brightsy-backed pane (`datasource: brightsy`) is Mac-only.', true);
    if (typeof doc === 'string') return text(doc, true);
    if (args.needs_decision) return decide(ctx, 'Form', 'Submit the form this chat just presented? Open it from the chat first, or write what to change.', ['Submit', 'Don’t submit'], `pane_id: ${idOf(doc)}`, extra.signal);
    return json({ ok: true, pane_id: idOf(doc), title: args.title, message: 'Schema pane accepted. The person can read it on their Mac and phone.' });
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
      const note = cloudNoteOf('notify_orchestrator', args)!;
      const refused = tooLarge(ctx, args);
      if (refused) return text(refused, true);
      ctx.show({ note: { id: note.id, reason: note.reason } });
      return json({ ok: true, reason: note.reason, message: 'Noted. The person sees it now; your orchestrator reads it with its next turn and is not woken.' });
    },
  );
}
