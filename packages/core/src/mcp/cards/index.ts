/**
 * Sideboard's own MCP App cards, for apps outside Sideboard that render
 * MCP Apps (Claude desktop's Code tab and chat, Codex desktop).
 *
 * Inside a Sideboard chat these tools already have native UI (side column,
 * composer, Board), so the server attaches no card there: a Sideboard-spawned
 * server always has a calling chat id in its env. See docs/system/architecture.md
 * ("Sideboard's own cards outside Sideboard").
 */
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SIDEBOARD_THREAD_ID_ENV } from '../profile.js';
import { sideboardCardHtml, type SideboardCardKind } from './card-html.js';

export type { SideboardCardKind } from './card-html.js';
export { sideboardCardHtml } from './card-html.js';

export const MCP_APP_MIME = 'text/html;profile=mcp-app';
export const MCP_APP_EXTENSION_ID = 'io.modelcontextprotocol/ui';

export const SIDEBOARD_CARD_URIS: Record<SideboardCardKind, string> = {
  artifact: 'ui://sideboard/artifact',
  board: 'ui://sideboard/board',
  fleet: 'ui://sideboard/fleet',
  question: 'ui://sideboard/question',
};

const CARD_DESCRIPTIONS: Record<SideboardCardKind, string> = {
  artifact: 'A document or log from present_artifact, shown inline',
  board: 'Sideboard workspaces by stage, with what needs you first',
  fleet: 'Sideboard orchestrators and the workspaces each owns, with what needs you first',
  question: 'An ask_user question with a Send answer button',
};

/**
 * Model-written artifact HTML often loads a chart or CSS library from these.
 * They apply to the nested artifact frame (srcdoc inherits the card's CSP).
 * connect-src stays empty: nothing in the card or the artifact can fetch out.
 */
export const ARTIFACT_RESOURCE_DOMAINS = [
  'https://cdn.jsdelivr.net',
  'https://unpkg.com',
  'https://cdnjs.cloudflare.com',
  'https://cdn.tailwindcss.com',
  'https://fonts.googleapis.com',
  'https://fonts.gstatic.com',
];

function cardUiMeta(kind: SideboardCardKind): Record<string, unknown> {
  return {
    prefersBorder: true,
    csp: kind === 'artifact' ? { resourceDomains: ARTIFACT_RESOURCE_DOMAINS } : {},
  };
}

/**
 * True when no Sideboard chat called this server — another app (Claude desktop,
 * Claude Code, Codex, Cursor) started it from its own MCP config. Sideboard
 * always sets the calling chat (or orchestrator) id when it injects the server.
 */
export function outsideSideboardChat(env: NodeJS.ProcessEnv = process.env): boolean {
  return !env[SIDEBOARD_THREAD_ID_ENV]?.trim() && !env.SIDEBOARD_ORCHESTRATOR_THREAD_ID?.trim();
}

/** Serve the three card documents as `ui://sideboard/*` resources. */
export function registerSideboardCardResources(server: McpServer): void {
  for (const kind of Object.keys(SIDEBOARD_CARD_URIS) as SideboardCardKind[]) {
    const uri = SIDEBOARD_CARD_URIS[kind];
    const ui = cardUiMeta(kind);
    server.registerResource(
      `sideboard-${kind}-card`,
      uri,
      { mimeType: MCP_APP_MIME, description: CARD_DESCRIPTIONS[kind], _meta: { ui } },
      async () => ({
        contents: [{ uri, mimeType: MCP_APP_MIME, text: sideboardCardHtml(kind), _meta: { ui } }],
      }),
    );
  }
}

/** Point a tool at its card (`_meta.ui.resourceUri`, plus the deprecated flat key older hosts read). */
export function attachSideboardCard(
  tool: RegisteredTool | undefined,
  kind: SideboardCardKind,
): void {
  if (!tool) return;
  const uri = SIDEBOARD_CARD_URIS[kind];
  tool.update({ _meta: { ...(tool._meta ?? {}), ui: { resourceUri: uri }, 'ui/resourceUri': uri } });
}

/**
 * True when the connected app said it renders MCP Apps HTML. Claude Code
 * offers this only when a host that draws cards started it (the desktop Code
 * tab); Codex forwards it only when Codex desktop declared it.
 */
export function clientRendersCards(server: McpServer): boolean {
  const caps = server.server.getClientCapabilities() as
    | { extensions?: Record<string, unknown>; experimental?: Record<string, unknown> }
    | undefined;
  const ext = (caps?.extensions?.[MCP_APP_EXTENSION_ID] ??
    caps?.experimental?.[MCP_APP_EXTENSION_ID]) as { mimeTypes?: unknown } | undefined;
  if (!ext || typeof ext !== 'object') return false;
  return !Array.isArray(ext.mimeTypes) || ext.mimeTypes.includes(MCP_APP_MIME);
}

/**
 * What the model is told when no Sideboard chat called. Without a card the
 * person has seen nothing, so the model must not act as if they had.
 */
export const OUTSIDE_SIDEBOARD_TEXT = {
  artifactCard: 'Shown inline in this chat as a Sideboard card.',
  artifactNone:
    'Nobody has seen this yet: no Sideboard chat called, and this app does not show MCP App cards. Put the document in your reply, or write it to a file and give the path.',
  questionCard:
    'The question is shown as a card in this chat. Stop and wait for the person’s answer.',
  questionNone:
    'Nobody has seen this question: no Sideboard chat called, and this app does not show MCP App cards. Ask it in your reply (or with this app’s own question tool) and wait.',
  paneNone:
    'No Sideboard chat called, so no pane opened and nobody has seen it. Show the content in your reply instead (a markdown table for records).',
  decisionNote:
    ' It is not on Sideboard’s Needs you list either: that needs a calling Sideboard chat. Ask for the decision in your reply and wait for the person’s answer.',
} as const;

export const OUTSIDE_SIDEBOARD_DESCRIPTION = {
  artifact:
    ' Called from an app outside Sideboard, it shows inline as a card where that app renders MCP Apps; the result says whether it did.',
  question:
    ' Called from an app outside Sideboard, it is a card with a Send answer button where that app renders MCP Apps; the result says whether it did.',
} as const;
