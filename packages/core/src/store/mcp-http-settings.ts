/**
 * Settings → Remote → Assistants: serve Sideboard's MCP (external profile) over
 * HTTP on 127.0.0.1 with on-Mac OAuth. Default off. Fields live on
 * `integrations` (`mcpHttpEnabled`, `mcpHttpPort`); app-settings.ts copies and
 * patches them through these helpers.
 */
export const DEFAULT_MCP_HTTP_PORT = 8790;

export type McpHttpSettingsFields = {
  /** Serve MCP over HTTP on loopback. Default off. */
  mcpHttpEnabled?: boolean;
  /** Loopback port. Omitted = {@link DEFAULT_MCP_HTTP_PORT}. */
  mcpHttpPort?: number;
  /** Also serve a public `https://m-…` address through the relay's edge (TLS ends on this Mac). Default off. */
  mcpEdgeEnabled?: boolean;
};

/** A usable unprivileged TCP port, or null. */
export function clampMcpHttpPort(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  return value >= 1024 && value <= 65535 ? value : null;
}

export function copyMcpHttpFromUnknown(source: Record<string, unknown>, out: McpHttpSettingsFields): void {
  if (typeof source.mcpHttpEnabled === 'boolean') out.mcpHttpEnabled = source.mcpHttpEnabled;
  if (typeof source.mcpEdgeEnabled === 'boolean') out.mcpEdgeEnabled = source.mcpEdgeEnabled;
  const port = clampMcpHttpPort(source.mcpHttpPort);
  if (port !== null) out.mcpHttpPort = port;
}

/** `null` clears a field; an unusable port also clears it (back to the default). */
export function patchMcpHttpSettings(
  patch: { mcpHttpEnabled?: boolean | null; mcpHttpPort?: number | null; mcpEdgeEnabled?: boolean | null },
  integrations: McpHttpSettingsFields,
): void {
  if ('mcpHttpEnabled' in patch) {
    if (patch.mcpHttpEnabled == null) delete integrations.mcpHttpEnabled;
    else integrations.mcpHttpEnabled = Boolean(patch.mcpHttpEnabled);
  }
  if ('mcpEdgeEnabled' in patch) {
    if (patch.mcpEdgeEnabled == null) delete integrations.mcpEdgeEnabled;
    else integrations.mcpEdgeEnabled = Boolean(patch.mcpEdgeEnabled);
  }
  if ('mcpHttpPort' in patch) {
    const port = clampMcpHttpPort(patch.mcpHttpPort);
    if (port === null) delete integrations.mcpHttpPort;
    else integrations.mcpHttpPort = port;
  }
}

/** Whether to serve, and on which port (pass `loadAppSettings().integrations`). */
export function mcpHttpSettingsFrom(integrations: McpHttpSettingsFields): { enabled: boolean; port: number; edge: boolean } {
  const enabled = integrations.mcpHttpEnabled === true;
  return { enabled, port: integrations.mcpHttpPort ?? DEFAULT_MCP_HTTP_PORT, edge: enabled && integrations.mcpEdgeEnabled === true };
}
