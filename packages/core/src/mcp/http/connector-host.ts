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
  type ConnectorHostStatus,
  type ConnectorParentMessage,
} from './connector-ipc.js';

export type { ConnectorGrantView, ConnectorHostStatus, ConnectorPendingView } from './connector-ipc.js';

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
  log?: (line: string) => void;
};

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

  constructor(private readonly opts: ConnectorHostOptions = {}) {
    this.store = opts.store ?? fileConnectorStateStore();
    this.status = { state: 'off', mcpUrl: null, error: null, pending: [], grants: this.savedGrants() };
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

  /** Match Settings → Remote → Assistants as saved now. */
  syncWithSettings(): void {
    this.sync(mcpHttpSettingsFrom(loadAppSettings().integrations));
  }

  /** Match the setting: start, restart on a port change, or stop. */
  sync(settings: { enabled: boolean; port: number }): void {
    if (!settings.enabled) {
      this.stop();
      return;
    }
    const running = this.child && (this.status.state === 'starting' || this.status.state === 'listening');
    if (running && this.port === settings.port) return;
    this.stop();
    this.wanted = true;
    this.fatal = false;
    this.restarts = [];
    this.port = settings.port;
    void this.spawnChild();
  }

  stop(): void {
    this.wanted = false;
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) child.kill('SIGTERM');
    this.set({ state: 'off', mcpUrl: null, error: null, pending: [], grants: this.savedGrants() });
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
      this.set({ state: 'starting', mcpUrl: null, pending: [] });
      setTimeout(() => {
        if (this.wanted && !this.child) void this.spawnChild();
      }, 2000).unref();
    });
  }

  private onMessage(msg: ConnectorChildMessage): void {
    switch (msg.type) {
      case 'listening':
        this.set({ state: 'listening', mcpUrl: msg.mcpUrl, error: null, grants: msg.grants });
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
