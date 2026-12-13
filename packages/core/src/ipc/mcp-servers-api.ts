import type { McpServerInput, McpServerPublic } from '../store/mcp-servers.js';

/** Settings → Connectors → MCP servers (store/mcp-servers.ts). Lists never carry values. */
export interface McpServersIpc {
  listMcpServers(): Promise<McpServerPublic[]>;
  saveMcpServer(input: McpServerInput): Promise<McpServerPublic[]>;
  setMcpServerEnabled(id: string, enabled: boolean): Promise<McpServerPublic[]>;
  removeMcpServer(id: string): Promise<McpServerPublic[]>;
  /** Start or connect, run `tools/list`, store the result. */
  testMcpServer(id: string): Promise<McpServerPublic[]>;
}
