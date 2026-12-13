/**
 * HTTP MCP entry: `node run-http.js --port 8790`. Built beside `run-stdio.js`
 * (tsup.mcp.config.ts) and started by {@link ConnectorHost} from the desktop
 * or `sideboard serve` when Settings → Remote → Assistants is on.
 *
 * Serves Sideboard's MCP (external profile only) over Streamable HTTP with
 * on-Mac OAuth, bound to 127.0.0.1. Consent comes from the parent over the
 * IPC channel (`http/connector-ipc.ts`). Run by hand (no IPC channel), it reads
 * `approve <CODE> | deny <CODE> | grants | revoke <GRANT_ID>` from stdin.
 */
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { dropNestedElectronEnvFromProcess } from '../hook/nested-electron-env.js';
import { bootstrapSystemCa } from '../http/system-ca.js';
import { maxOrchThreads } from '../store/app-settings.js';
import { appDataDir } from '../store/paths.js';
import { outsideSideboardChat, SIDEBOARD_MCP_PROFILE_ENV } from './profile.js';
import { createSideboardMcpServer } from './server.js';
import { fileConnectorStateStore } from './http/connector-auth.js';
import { grantView, pendingView, type ConnectorChildMessage, type ConnectorParentMessage, type EdgeSessionView } from './http/connector-ipc.js';
import { startEdgeConnector, type EdgeConnectorHandle } from './http/edge-connector.js';
import { startMcpHttpServer } from './http/http-server.js';

dropNestedElectronEnvFromProcess();
bootstrapSystemCa();

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const toParent = (msg: ConnectorChildMessage) => process.send?.(msg);
const log = (line: string) => process.stderr.write(`[sideboard-mcp-http] ${line}\n`);

async function main(): Promise<void> {
  // Several tools still read the calling chat from env; a connector has none.
  if (!outsideSideboardChat() || process.env[SIDEBOARD_MCP_PROFILE_ENV]) {
    throw new Error('run-http serves the external profile only: unset SIDEBOARD_THREAD_ID, SIDEBOARD_ORCHESTRATOR_THREAD_ID, and SIDEBOARD_MCP_PROFILE');
  }
  const viaIpc = typeof process.send === 'function';
  const handle = await startMcpHttpServer({
    port: Number(arg('--port') ?? 8790),
    store: fileConnectorStateStore(),
    createMcpServer: () => createSideboardMcpServer({ profile: 'external' }),
    createWorkspaceCap: () => maxOrchThreads(),
    allowedOrigins: (arg('--allow-origin') ?? '').split(',').filter(Boolean),
    onPending: (p) => {
      toParent({ type: 'pending', pending: pendingView(p) });
      if (!viaIpc) log(`${p.clientName} (${p.redirectHost}) asks for access: type "approve ${p.code}" or "deny ${p.code}"`);
    },
    onPendingResolved: (code) => toParent({ type: 'pending_resolved', code }),
    onGrantsChanged: (grants) => toParent({ type: 'grants', grants: grants.map(grantView) }),
    log,
  });
  toParent({ type: 'listening', mcpUrl: handle.mcpUrl, grants: handle.auth.listGrants().map(grantView) });
  log(`MCP endpoint ${handle.mcpUrl}`);

  // Public address: the parent hands over a relay session (and fresh credentials before they expire).
  let session: EdgeSessionView | null = null;
  let edge: EdgeConnectorHandle | null = null;
  const onEdge = (next: EdgeSessionView | null) => {
    if (!next) {
      edge?.stop();
      edge = null;
      session = null;
      return;
    }
    const moved = session && session.host !== next.host;
    session = next;
    handle.setPublicOrigin(new URL(next.mcpUrl).origin);
    if (edge && !moved) return;
    edge?.stop();
    edge = startEdgeConnector({
      session: () => session!,
      dir: join(appDataDir(), 'mcp-edge'),
      accept: (socket) => handle.acceptConnection(socket),
      onState: (s) => toParent({ type: 'edge-state', ...s }),
      log,
    });
  };

  const act = (msg: ConnectorParentMessage) => {
    try {
      if (msg.type === 'approve') handle.auth.approve(msg.code);
      else if (msg.type === 'deny') handle.auth.deny(msg.code);
      else if (msg.type === 'revoke') handle.auth.revokeGrant(msg.grantId);
      else if (msg.type === 'edge') onEdge(msg.session);
      else if (msg.type === 'edge-off') onEdge(null);
    } catch (err) {
      log(err instanceof Error ? err.message : String(err));
    }
  };
  if (viaIpc) {
    process.on('message', (msg) => act(msg as ConnectorParentMessage));
    // The parent quit without a clean stop: do not outlive it.
    process.on('disconnect', () => void handle.close().then(() => process.exit(0)));
  } else {
    createInterface({ input: process.stdin }).on('line', (line) => {
      const [cmd, id] = line.trim().split(/\s+/);
      if ((cmd === 'approve' || cmd === 'deny') && id) act({ type: cmd, code: id });
      else if (cmd === 'revoke' && id) act({ type: 'revoke', grantId: id });
      else if (cmd === 'grants') for (const g of handle.auth.listGrants()) log(`${g.id} ${g.clientName} ${g.redirectHost} ${g.scopes.join(' ')}`);
      else if (cmd) log('commands: approve <CODE> | deny <CODE> | grants | revoke <GRANT_ID>');
    });
  }
  const stop = () => void handle.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  const inUse = (err as NodeJS.ErrnoException)?.code === 'EADDRINUSE';
  toParent({ type: 'error', message: inUse ? `Port ${arg('--port') ?? 8790} is in use. Pick another port.` : message });
  console.error(err);
  process.exitCode = 1;
  // Let the IPC message flush, then leave.
  setTimeout(() => process.exit(1), 200);
});
