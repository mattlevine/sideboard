import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { findSideboardMcpJsEntry } from '../../agents/injected-mcp.js';
import { applyNodeLaunch, resolveNodeLaunch } from '../../agents/node-launch.js';
import { stripNestedElectronEnv } from '../../hook/nested-electron-env.js';
import { loadAppSettings } from '../../store/app-settings.js';
import { mcpHttpSettingsFrom } from '../../store/mcp-http-settings.js';
import { appDataDir } from '../../store/paths.js';
import { fileConnectorStateStore, type ConnectorStateStore } from './connector-auth.js';
import {
  grantView,
  type ConnectorChildMessage,
  type ConnectorEdgeStatus,
  type ConnectorHostStatus,
  type ConnectorParentMessage,
  type EdgeSessionView,
} from './connector-ipc.js';
import { EdgeSessionRefused, edgeSessionKey, fetchEdgeSession } from './edge-session.js';

export type { ConnectorEdgeStatus, ConnectorGrantView, ConnectorHostStatus, ConnectorPendingView } from './connector-ipc.js';

/**
 * Parent side of the HTTP MCP connector: the desktop main process (or
 * `sideboard serve`, whichever hosts this Mac) runs `run-http.js` as a child
 * under real Node, like every stdio MCP. Tool calls there queue sends that
 * the live host adopts, and the host's main thread never runs MCP handlers.
 * Consent and revoke cross the child's IPC channel; this class keeps the
 * status the UI shows (pending requests, connected assistants, errors).
 */

const RESTART_WINDOW_MS = 5 * 60 * 1000;
const MAX_RESTARTS = 3;

/** Env vars that would make the child think a Sideboard chat called it. */
const CALLER_ENV = ['SIDEBOARD_THREAD_ID', 'SIDEBOARD_ORCHESTRATOR_THREAD_ID', 'SIDEBOARD_MCP_PROFILE', 'SIDEBOARD_AGENT_RPC_NATIVE'];

/** `run-http.js` beside the `run-stdio.js` this install would inject (packaged `core-dist/mcp`, or core `dist/mcp`). */
export function findMcpHttpEntry(): string | null {
  const override = process.env.SIDEBOARD_MCP_HTTP_ENTRY?.trim();
  if (override) return existsSync(override) ? override : null;
  const stdio = findSideboardMcpJsEntry();
  if (!stdio || !/run-stdio\.c?js$/.test(stdio)) return null;
  const http = stdio.replace(/run-stdio\.(c?js)$/, 'run-http.$1');
  return existsSync(http) ? http : null;
}

export type ConnectorHostOptions = {
  entry?: () => string | null;
  store?: ConnectorStateStore;
  /** This Mac's public-address session from the relay (default: `fetchEdgeSession`). */
  edgeSession?: () => Promise<EdgeSessionView>;
  /** Shortest wait before asking the relay for a fresh credential (tests shorten it). */
  edgeRefreshMinMs?: number;
  log?: (line: string) => void;
};

const EDGE_OFF: ConnectorEdgeStatus = { state: 'off', url: null, error: null };
/** Ask the relay for a fresh credential this long before the current one expires. */
const EDGE_REFRESH_LEAD_MS = 3 * 60 * 1000;
const EDGE_RETRY_MS = 60 * 1000;

export class ConnectorHost {
  private child: ChildProcess | null = null;
  private port = 0;
  private wanted = false;
  private fatal = false;
  private restarts: number[] = [];
  private stderrTail = '';
  private readonly listeners = new Set<(status: ConnectorHostStatus) => void>();
  private status: ConnectorHostStatus;
  private readonly store: ConnectorStateStore;
  private edgeWanted = false;
  /** Who the public address speaks for (`edgeSessionKey`); a change closes the tunnel at once. */
  private edgeAccount = '';
  /** When the credential the child holds runs out. */
  private edgeExpiresAt = 0;
  private edgeTimer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: ConnectorHostOptions = {}) {
    this.store = opts.store ?? fileConnectorStateStore();
    this.status = { state: 'off', mcpUrl: null, error: null, pending: [], grants: this.savedGrants(), edge: EDGE_OFF };
  }

  /** The running HTTP MCP child's pid (tests that suspend it, as a sleeping Mac would be). */
  childPid(): number | undefined {
    return this.child?.pid;
  }

  getStatus(): ConnectorHostStatus {
    return this.status;
  }

  onChange(listener: (status: ConnectorHostStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(patch: Partial<ConnectorHostStatus>): void {
    this.status = { ...this.status, ...patch };
    for (const fn of this.listeners) fn(this.status);
  }

  private savedGrants(): ConnectorHostStatus['grants'] {
    return (this.store.load()?.grants ?? []).map(grantView).sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Match Settings → Remote → Assistants (and the Phone sign-in it rides on) as saved now. */
  syncWithSettings(): void {
    const { integrations } = loadAppSettings();
    this.sync({ ...mcpHttpSettingsFrom(integrations), edgeAccount: edgeSessionKey(integrations) });
  }

  /**
   * Match the setting: start, restart on a port change, or stop; turn the public address on or off.
   * `edgeAccount` is `edgeSessionKey` (sign-out, sign-in, a relay switch change it).
   */
  sync(settings: { enabled: boolean; port: number; edge?: boolean; edgeAccount?: string }): void {
    if (!settings.enabled) {
      this.stop();
      return;
    }
    const running = this.child && (this.status.state === 'starting' || this.status.state === 'listening');
    const account = settings.edgeAccount ?? '';
    if (account !== this.edgeAccount) {
      this.edgeAccount = account;
      // The tunnel speaks for the old account: close it now, then ask the relay again as the new one.
      if (this.edgeWanted && settings.edge) {
        this.closeEdge();
        void this.refreshEdge();
      }
    }
    this.setEdgeWanted(Boolean(settings.edge));
    if (!running || this.port !== settings.port) {
      this.killChild();
      this.wanted = true;
      this.fatal = false;
      this.restarts = [];
      this.port = settings.port;
      void this.spawnChild();
    }
  }

  stop(): void {
    this.wanted = false;
    this.setEdgeWanted(false);
    this.killChild();
  }

  /** End the child; a wanted public address waits for the next `listening`. */
  private killChild(): void {
    this.clearEdgeTimer();
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) child.kill('SIGTERM');
    const edge = this.edgeWanted ? { state: 'starting' as const, url: this.status.edge.url, error: null } : EDGE_OFF;
    this.set({ state: 'off', mcpUrl: null, error: null, pending: [], grants: this.savedGrants(), edge });
  }

  private clearEdgeTimer(): void {
    if (this.edgeTimer) clearTimeout(this.edgeTimer);
    this.edgeTimer = null;
  }

  private setEdgeWanted(on: boolean): void {
    if (on === this.edgeWanted) return;
    this.edgeWanted = on;
    this.clearEdgeTimer();
    if (on) {
      if (this.status.state === 'listening' && this.child) void this.refreshEdge();
      else this.set({ edge: { state: 'starting', url: null, error: null } });
    } else {
      this.closeEdge();
      this.set({ edge: EDGE_OFF });
    }
  }

  /** Close the child's tunnel now. The edge also drops it when its credential runs out. */
  private closeEdge(): void {
    this.edgeExpiresAt = 0;
    this.send({ type: 'edge', session: null });
  }

  /** Get (or renew) the relay session and hand it to the child; retry on failure. */
  private async refreshEdge(): Promise<void> {
    this.clearEdgeTimer();
    if (!this.edgeWanted || !this.child?.connected) return;
    if (this.status.edge.state === 'off' || this.status.edge.state === 'error') {
      this.set({ edge: { state: 'starting', url: this.status.edge.url, error: null } });
    }
    const account = this.edgeAccount;
    try {
      const session = await (this.opts.edgeSession ?? fetchEdgeSession)();
      // Signed out or switched relays while asking: that answer is for the old account.
      if (!this.edgeWanted || !this.child?.connected || account !== this.edgeAccount) return;
      this.send({ type: 'edge', session });
      this.edgeExpiresAt = session.expiresAt;
      if (this.status.edge.url !== session.mcpUrl) this.set({ edge: { ...this.status.edge, url: session.mcpUrl } });
      const wait = Math.max(this.opts.edgeRefreshMinMs ?? 10_000, session.expiresAt - Date.now() - EDGE_REFRESH_LEAD_MS);
      this.edgeTimer = setTimeout(() => void this.refreshEdge(), wait);
    } catch (err) {
      if (!this.edgeWanted || account !== this.edgeAccount) return;
      // Refused (signed out, Mac forgotten): stop serving now. Relay unreachable: the credential the
      // child holds still counts until it runs out (when the edge drops the tunnel too); then close.
      const refused = err instanceof EdgeSessionRefused;
      if (refused || Date.now() >= this.edgeExpiresAt) this.closeEdge();
      this.set({ edge: { state: 'error', url: this.status.edge.url, error: err instanceof Error ? err.message : String(err) } });
      // Still serving: try again before the credential runs out, so the tunnel closes on time if the relay stays down.
      const left = this.edgeExpiresAt - Date.now();
      const retryIn = left > 0 ? Math.min(EDGE_RETRY_MS, left) : EDGE_RETRY_MS;
      if (!(refused && err.signedOut)) this.edgeTimer = setTimeout(() => void this.refreshEdge(), retryIn);
    }
    this.edgeTimer?.unref?.();
  }

  approve(code: string): void {
    this.send({ type: 'approve', code });
  }

  deny(code: string): void {
    this.send({ type: 'deny', code });
  }

  /** Revoke at once: through the running child (which also closes sessions), else in the saved file. */
  revoke(grantId: string): void {
    if (this.child?.connected) {
      this.send({ type: 'revoke', grantId });
      return;
    }
    const state = this.store.load();
    if (!state) return;
    this.store.save({
      ...state,
      grants: state.grants.filter((g) => g.id !== grantId),
      tokens: state.tokens.filter((t) => t.grantId !== grantId),
    });
    this.set({ grants: this.savedGrants() });
  }

  private send(msg: ConnectorParentMessage): void {
    if (this.child?.connected) this.child.send(msg);
  }

  private async spawnChild(): Promise<void> {
    const entry = (this.opts.entry ?? findMcpHttpEntry)();
    if (!entry) {
      this.set({ state: 'error', error: 'This install has no HTTP MCP entry (run-http.js). Rebuild core or reinstall Sideboard.' });
      return;
    }
    this.set({ state: 'starting', error: null });
    const launch = applyNodeLaunch(await resolveNodeLaunch(entry), [entry, '--port', String(this.port)]);
    if (!this.wanted) return;
    const env: NodeJS.ProcessEnv = { ...stripNestedElectronEnv(process.env), ...launch.env, SIDEBOARD_APP_DATA: appDataDir() };
    for (const key of CALLER_ENV) delete env[key];
    const child = spawn(launch.file, launch.args, { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env });
    this.child = child;
    this.stderrTail = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
      for (const line of chunk.split('\n')) if (line.trim()) this.opts.log?.(line.trim());
    });
    child.on('message', (raw) => {
      if (this.child !== child) return;
      this.onMessage(raw as ConnectorChildMessage);
    });
    child.on('exit', (code) => {
      if (this.child !== child) return;
      this.child = null;
      if (!this.wanted) return;
      if (this.fatal) return; // the child said why (port in use); a restart would fail the same way
      const now = Date.now();
      this.restarts = this.restarts.filter((t) => t > now - RESTART_WINDOW_MS);
      const lastLine = this.stderrTail.trim().split('\n').pop() ?? '';
      if (this.restarts.length >= MAX_RESTARTS) {
        this.set({ state: 'error', mcpUrl: null, pending: [], error: `The HTTP MCP server keeps stopping (exit ${code}). ${lastLine}`.trim() });
        return;
      }
      this.restarts.push(now);
      this.clearEdgeTimer();
      this.set({ state: 'starting', mcpUrl: null, pending: [], ...(this.edgeWanted ? { edge: { state: 'starting', url: this.status.edge.url, error: null } } : {}) });
      setTimeout(() => {
        if (this.wanted && !this.child) void this.spawnChild();
      }, 2000).unref();
    });
  }

  private onMessage(msg: ConnectorChildMessage): void {
    switch (msg.type) {
      case 'listening':
        this.set({ state: 'listening', mcpUrl: msg.mcpUrl, error: null, grants: msg.grants });
        if (this.edgeWanted) void this.refreshEdge();
        return;
      case 'edge-state':
        if (this.edgeWanted) this.set({ edge: { state: msg.state, url: msg.url, error: msg.error ?? null } });
        return;
      case 'pending':
        this.set({ pending: [...this.status.pending.filter((p) => p.code !== msg.pending.code), msg.pending] });
        return;
      case 'pending_resolved':
        this.set({ pending: this.status.pending.filter((p) => p.code !== msg.code) });
        return;
      case 'grants':
        this.set({ grants: msg.grants });
        return;
      case 'error':
        this.fatal = true;
        this.set({ state: 'error', mcpUrl: null, error: msg.message, pending: [] });
        return;
    }
  }
}
