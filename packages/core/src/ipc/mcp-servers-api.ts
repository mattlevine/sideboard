import type { McpServerInput, McpServerRecord } from '../store/mcp-servers.js';

/** Settings → Connectors → MCP servers (store/mcp-servers.ts). Lists never carry values. */
export interface McpServersIpc {
  listMcpServers(): Promise<McpServerRecord[]>;
  saveMcpServer(input: McpServerInput): Promise<McpServerRecord[]>;
  setMcpServerEnabled(id: string, enabled: boolean): Promise<McpServerRecord[]>;
  /** This Mac only: on keeps the server out of the person's cloud, and takes it back (self-hosted-cloud.md §23). */
  setMcpServerMacOnly(id: string, macOnly: boolean): Promise<McpServerRecord[]>;
  removeMcpServer(id: string): Promise<McpServerRecord[]>;
  /** Start or connect, run `tools/list`, store the result. */
  testMcpServer(id: string): Promise<McpServerRecord[]>;
  /** OAuth sign-in in the system browser (remote only). Resolves once signed in. */
  connectMcpServer(id: string): Promise<McpServerRecord[]>;
  cancelMcpServerConnect(id: string): Promise<void>;
  /** Revoke at the server when it can, and forget the tokens. */
  disconnectMcpServer(id: string): Promise<McpServerRecord[]>;
  /** Any list change in the main process (refresh, needs sign-in, edits). */
  onMcpServersChanged(listener: (servers: McpServerRecord[]) => void): () => void;
}
