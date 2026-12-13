import { useSyncExternalStore } from 'react';
import type { ConnectorHostStatus, ConnectorPendingView } from '@sideboard-ai/core';

/**
 * Live status of the HTTP MCP connector (Settings → Remote → Assistants):
 * pending sign-ins for Needs you, connected assistants, and errors. One
 * app-lifetime subscription to `connector:changed`, read by every view.
 */
const OFF: ConnectorHostStatus = { state: 'off', mcpUrl: null, error: null, pending: [], grants: [], edge: { state: 'off', url: null, error: null } };

let current: ConnectorHostStatus = OFF;
let started = false;
const listeners = new Set<() => void>();

function apply(next: ConnectorHostStatus): void {
  current = next;
  for (const fn of listeners) fn();
}

function start(): void {
  if (started) return;
  started = true;
  const api = window.sideboard;
  void api.getConnectorStatus?.().then(apply).catch(() => undefined);
  api.onConnectorChanged?.(apply);
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useConnectorStatus(): ConnectorHostStatus {
  start();
  return useSyncExternalStore(subscribe, () => current);
}

/** Sign-ins waiting on the person, oldest first (Needs you and its badge). */
export function useConnectorPending(): ConnectorPendingView[] {
  return useConnectorStatus().pending;
}

/** Plain words for what an assistant may do. */
export function connectorAccessLabel(scopes: readonly string[]): string {
  return scopes.includes('sideboard:write') ? 'Can see the board and chats, and start and steer agents' : 'Can see the board and chats';
}
