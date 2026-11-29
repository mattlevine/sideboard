import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { writePersonPost } from '../store/person-post.js';
import { mcpJson } from './issue-list.js';
import { SIDEBOARD_THREAD_ID_ENV } from './profile.js';

/** Core write used by the MCP tool (and unit tests). */
export function postToPersonResult(
  text: string,
  threadId = process.env[SIDEBOARD_THREAD_ID_ENV]?.trim() || '',
): { ok: true; text: string; message: string } | { ok: false; error: string } {
  const id = threadId.trim();
  if (!id) {
    return {
      ok: false,
      error: 'post_to_person needs SIDEBOARD_THREAD_ID (injected Sideboard MCP only)',
    };
  }
  try {
    const record = writePersonPost(id, text);
    return {
      ok: true,
      text: record.text,
      message:
        'Person post accepted. When this turn finishes, phone / get_turn_result / Slack / Brightsy prefer this text. Desktop still shows the full session.',
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Person-facing reply for this turn. When used, remotes and get_turn_result
 * prefer this text; the desktop session still shows the full turn.
 */
export function registerPostToPersonTool(server: McpServer, catalog: Set<string>): void {
  if (!catalog.has('post_to_person')) return;
  server.tool(
    'post_to_person',
    'Post the person-facing reply for this turn. When you call this, that text is the reply on the phone, get_turn_result, and Slack/Brightsy — not whatever other assistant prose you wrote in the session. The desktop session still shows the full turn with Worked-for. Call once near the end with the short message the person should see. A harness that never calls it behaves as today (last agent text is the reply). Not for questions — use ask_user. Not for side-column documents — use present_artifact / present_schema.',
    {
      text: z
        .string()
        .min(1)
        .describe('Person-facing reply (markdown ok). This becomes the turn reply for remotes.'),
    },
    async ({ text }) => {
      const result = postToPersonResult(text);
      return mcpJson(result, !result.ok);
    },
  );
}
