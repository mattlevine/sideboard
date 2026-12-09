import {
  CLAUDE_AI_CONNECTOR_MISS_MAX_AGE_MS,
  listClaudeAiConnectors,
  parseClaudeAiConnectorList,
  type ClaudeAiConnector,
} from '../mcp-ui/claude-connectors.js';

/**
 * Config key Claude turns into `mcp__claude_ai_PostHog__*`.
 * `--strict-mcp-config` skips the account connector fetch, so this server has
 * to be passed in `--mcp-config`. Dynamic scope is the one scope that keeps
 * `type: "claudeai-proxy"`.
 */
export const CLAUDE_POSTHOG_CONNECTOR_SERVER = 'claude.ai PostHog';

const PROXY_ORIGIN = 'https://mcp-proxy.anthropic.com';

export type ClaudeAiProxyConfig = {
  type: 'claudeai-proxy';
  id: string;
  url: string;
  displayName: string;
  alwaysLoad: true;
};

let turnOverride: (() => Promise<ClaudeAiProxyConfig | null>) | undefined;

export function setClaudePosthogConnectorForTests(
  fn: (() => Promise<ClaudeAiProxyConfig | null>) | undefined,
): void {
  turnOverride = fn;
}

function isPosthogName(value: string): boolean {
  const head = value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)[0];
  return head === 'posthog';
}

/** Pick the signed-in PostHog connector (primary install first) from the shared list. */
export function posthogConnectorFromConnectors(
  connectors: readonly ClaudeAiConnector[],
): ClaudeAiProxyConfig | null {
  const row = connectors.find((connector) => isPosthogName(connector.displayName));
  if (!row) return null;
  return {
    type: 'claudeai-proxy',
    id: row.id,
    url: `${PROXY_ORIGIN}/v1/mcp/${row.id}`,
    displayName: 'PostHog',
    alwaysLoad: true,
  };
}

/** Pick the signed-in PostHog connector from a raw `GET /v1/mcp_servers` body. */
export function posthogConnectorFromList(body: unknown): ClaudeAiProxyConfig | null {
  return posthogConnectorFromConnectors(parseClaudeAiConnectorList(body));
}

/**
 * Connector entry for this Claude turn. Unit tests skip the account fetch
 * unless they install an override — a real lookup reads the Claude login.
 * Shares the list, cache, and timeout with the MCP Apps host. A cached list
 * without PostHog is refetched after 30s, so a connector added on claude.ai
 * shows up without waiting out the 5 minute list cache.
 */
export async function claudePosthogConnectorForTurn(): Promise<ClaudeAiProxyConfig | null> {
  if (turnOverride) return turnOverride();
  if (process.env.VITEST) return null;
  const cached = posthogConnectorFromConnectors(await listClaudeAiConnectors());
  if (cached) return cached;
  return posthogConnectorFromConnectors(
    await listClaudeAiConnectors({ maxAgeMs: CLAUDE_AI_CONNECTOR_MISS_MAX_AGE_MS }),
  );
}
