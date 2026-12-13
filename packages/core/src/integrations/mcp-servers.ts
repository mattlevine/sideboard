/** Public surface for Settings → Connectors → MCP servers (one line in the core barrel). */
export * from '../store/mcp-servers.js';
export { probeMcpServer, testMcpServer } from './mcp-server-test.js';
export type { McpServersIpc } from '../ipc/mcp-servers-api.js';
