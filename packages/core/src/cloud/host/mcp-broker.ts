import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ResolvedMcpServer } from '../../store/mcp-servers.js';
import type { Admission } from './host-admission.js';

/**
 * The cloud host's MCP broker as S2's router and launch path call it
 * (docs/system/self-hosted-cloud.md §2.4, §2.6; S3 owns the implementation).
 *
 * - `handle` gets every request under `/mcp/` on 8791, after the router has
 *   checked the machine token and the source address. `workspace` is the
 *   workspace the **connection** is bound to, never one the request names.
 *   `Authorization: Bearer <launch MCP bearer>` arrives unchanged; the
 *   router's own machine header is removed. The body is not read: it streams
 *   (up to 8 MiB, the broker's cap), and the response may stream (SSE). A
 *   client that goes away closes `res`. Admission (S3's kind `mcp`) is the
 *   broker's to ask, first.
 * - `beginLaunch` runs on every launch-env fetch. Its servers go to the
 *   workspace host, which hands them to the harness through
 *   `claudeRegisteredMcpLaunch` / `codexRegisteredMcpLaunch` /
 *   `mcpJsonEntries`. `end` is called when the launch ends, its machine's
 *   connection drops, or revoke and Lock end its launches.
 * - Workspace and launch ids match {@link MCP_ID}: they are signed into
 *   `mcp-write` approvals (§19.1 R5).
 */

export const MCP_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export type McpLaunch = { servers: ResolvedMcpServer[]; end: () => void };

export interface CloudMcpBroker {
  handle(req: IncomingMessage, res: ServerResponse, ctx: { workspace: string }): void | Promise<void>;
  beginLaunch(input: { workspace: string; launch: string; project: string; only?: readonly string[] }): McpLaunch | Promise<McpLaunch>;
}

/**
 * Until S3's broker is installed (`host.mcp = …`): no servers for any launch,
 * and every request refused. With no launch bearer in existence, 401 is the
 * only answer; it is audited like any other refusal on 8791.
 */
export function stubMcpBroker(host: {
  audit(event: string, data: Record<string, string | number | boolean | null>): void;
  admission(kind: string): Admission;
}): CloudMcpBroker {
  return {
    beginLaunch: () => ({ servers: [], end: () => {} }),
    handle(req, res, ctx) {
      req.resume();
      const admitted = host.admission('workspace-launch');
      if (!admitted.allow) {
        res.writeHead(503, { 'retry-after': String(admitted.retryAfter ?? 30), 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: admitted.reason }));
        return;
      }
      host.audit('router-refused', { route: 'mcp', status: 401, reason: 'no live launch bearer for this workspace', workspace: ctx.workspace });
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'no live launch bearer for this workspace' }));
    },
  };
}
