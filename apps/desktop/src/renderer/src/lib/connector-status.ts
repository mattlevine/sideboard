import type { ConnectorHostStatus, ConnectorPendingView } from '@sideboard-ai/core';
import { ipcSnapshotStore } from './ipc-snapshot-store';

/**
 * Live status of the HTTP MCP connector (Settings → Remote → Assistants):
 * pending sign-ins for Needs you, connected assistants, and errors. One
 * app-lifetime subscription to `connector:changed`, read by every view.
 */
const OFF: ConnectorHostStatus = { state: 'off', mcpUrl: null, error: null, pending: [], grants: [], edge: { state: 'off', url: null, error: null } };

const store = ipcSnapshotStore<ConnectorHostStatus>(
  OFF,
  () => window.sideboard.getConnectorStatus?.(),
  (apply) => window.sideboard.onConnectorChanged?.(apply),
);

export function useConnectorStatus(): ConnectorHostStatus {
  return store.use();
}

/** Sign-ins waiting on the person, oldest first (Needs you and its badge). */
export function useConnectorPending(): ConnectorPendingView[] {
  return useConnectorStatus().pending;
}

/** Plain words for what an assistant may do. */
export function connectorAccessLabel(scopes: readonly string[]): string {
  return scopes.includes('sideboard:write') ? 'Can see the board and chats, and start and steer agents' : 'Can see the board and chats';
}
