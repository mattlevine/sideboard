import type { ConnectorHostStatus } from '../mcp/http/connector-ipc.js';

/** Settings → Remote → Assistants and the Needs you consent card (MCP over HTTP). */
export interface ConnectorIpc {
  getConnectorStatus(): Promise<ConnectorHostStatus>;
  /** The person approved the code an assistant's sign-in page shows. */
  approveConnector(code: string): Promise<void>;
  denyConnector(code: string): Promise<void>;
  /** Drops the assistant's tokens and closes its open sessions. */
  revokeConnector(grantId: string): Promise<void>;
  onConnectorChanged(listener: (status: ConnectorHostStatus) => void): () => void;
}
