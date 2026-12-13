/**
 * SPIKE entry (not in the shipped bundle). Build ad hoc:
 *   pnpm --filter @sideboard-ai/core exec tsup src/mcp/http/run-http.ts --format esm -d .spike-dist --define.__SIDEBOARD_CORE_VERSION__='"spike"'
 * then `node packages/core/.spike-dist/run-http.js [--port 8790]`.
 *
 * Serves Sideboard's MCP (external profile only) over Streamable HTTP with a
 * local OAuth issuer, bound to 127.0.0.1. Consent is typed here, standing in
 * for the Needs you card the desktop and phone would show:
 *   approve <CODE> | deny <CODE> | grants | revoke <GRANT_ID>
 * Point SIDEBOARD_APP_DATA (and HOME) at a throwaway store when trying it.
 */
import { createInterface } from 'node:readline';
import { dropNestedElectronEnvFromProcess } from '../../hook/nested-electron-env.js';
import { bootstrapSystemCa } from '../../http/system-ca.js';
import { outsideSideboardChat, SIDEBOARD_MCP_PROFILE_ENV } from '../profile.js';
import { createSideboardMcpServer } from '../server.js';
import { startMcpHttpServer } from './http-server.js';

dropNestedElectronEnvFromProcess();
bootstrapSystemCa();

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  // Several tools still read the calling chat from env; a connector has none.
  if (!outsideSideboardChat() || process.env[SIDEBOARD_MCP_PROFILE_ENV]) {
    throw new Error('run-http serves the external profile only: unset SIDEBOARD_THREAD_ID, SIDEBOARD_ORCHESTRATOR_THREAD_ID, and SIDEBOARD_MCP_PROFILE');
  }
  const log = (line: string) => process.stderr.write(`[sideboard-mcp-http] ${line}\n`);
  const handle = await startMcpHttpServer({
    port: Number(arg('--port') ?? 8790),
    createMcpServer: () => createSideboardMcpServer({ profile: 'external' }),
    allowedOrigins: (arg('--allow-origin') ?? '').split(',').filter(Boolean),
    onPending: (p) => log(`type "approve ${p.code}" to let ${p.clientName} in, or "deny ${p.code}"`),
    log,
  });
  log(`MCP endpoint ${handle.mcpUrl}`);
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const [cmd, id] = line.trim().split(/\s+/);
    try {
      if (cmd === 'approve' && id) {
        const g = handle.auth.approve(id, handle.origin);
        log(`approved ${g.clientName}: grant ${g.id} (${g.scopes.join(' ')})`);
      } else if (cmd === 'deny' && id) {
        handle.auth.deny(id, handle.origin);
        log(`denied ${id}`);
      } else if (cmd === 'grants') {
        for (const g of handle.auth.listGrants()) log(`${g.id} ${g.clientName} ${g.redirectHost} ${g.scopes.join(' ')}`);
      } else if (cmd === 'revoke' && id) {
        log(handle.auth.revokeGrant(id) ? `revoked ${id}` : `no grant ${id}`);
      } else if (cmd) {
        log('commands: approve <CODE> | deny <CODE> | grants | revoke <GRANT_ID>');
      }
    } catch (err) {
      log(err instanceof Error ? err.message : String(err));
    }
  });
  const stop = () => void handle.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
