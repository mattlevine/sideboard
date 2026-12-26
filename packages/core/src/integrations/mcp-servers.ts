/**
 * Public surface for Settings → Connectors → MCP servers (one line in the core
 * barrel). Named exports only: the vault readers and writers in
 * store/mcp-servers.ts stay inside core.
 */
export {
  isReservedMcpServerName,
  listMcpServers,
  mcpServerAllowedFor,
  mcpServersPath,
  onMcpServersChanged,
  registeredMcpServerNames,
  removeMcpServer,
  saveMcpServer,
  setMcpServerEnabled,
  setMcpServerMacOnly,
  type McpServerInput,
  type McpServerOAuthState,
  type McpServerRecord,
  type McpServerScope,
  type McpServerSecretInput,
  type McpServerTestStatus,
  type McpServerTransport,
  type ResolvedMcpServer,
} from '../store/mcp-servers.js';
export { testMcpServer } from './mcp-server-test.js';
export {
  connectMcpServer,
  disconnectMcpServer,
  McpOAuthCancelledError,
  startMcpOAuthRefresher,
} from './mcp-server-oauth.js';
