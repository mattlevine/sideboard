import { useMemo } from 'react';
import type { McpServerRecord } from '@sideboard-ai/core';
import { ipcSnapshotStore } from './ipc-snapshot-store';

/**
 * Registered MCP servers as main last wrote them (Settings → Connectors → MCP
 * servers). Main pushes `mcpServers:changed` on every list write, so a token
 * refresh failure in the agent proxy reaches Needs you without a reload.
 */
const store = ipcSnapshotStore<McpServerRecord[]>(
  [],
  () => window.sideboard.listMcpServers?.(),
  (apply) => window.sideboard.onMcpServersChanged?.(apply),
);

export const applyMcpServers = store.apply;

export function useMcpServers(): McpServerRecord[] {
  return store.use();
}

/** Enabled remote servers whose sign-in failed: Needs you offers Reconnect. Stable until the list changes. */
export function useMcpSignInsNeeded(): McpServerRecord[] {
  const servers = useMcpServers();
  return useMemo(
    () => servers.filter((s) => s.enabled && s.transport === 'http' && s.oauth?.state === 'needs-auth'),
    [servers],
  );
}
