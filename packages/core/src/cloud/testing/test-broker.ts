import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { CloudMcpBroker } from '../host/mcp-broker.js';
import { MCP_HOSTNAME } from '../workspace/wire.js';

/**
 * A stand-in for S3's broker with its contract (mcp-broker.ts), for S2's
 * checks: one bearer per launch, bound to that launch's workspace, refused
 * (401, audited) when missing, unknown, ended, or another workspace's.
 * Paths: `sse` streams two events with a pause the test controls, `echo`
 * counts the body, anything else answers `mcp-ok`.
 */
export type TestBroker = CloudMcpBroker & {
  launches: { workspace: string; launch: string; project: string; ended: boolean }[];
  seen: { workspace: string; path: string; authorization: string | null; machineHeader: string | null; method: string }[];
  closed: string[];
  releaseSse: () => void;
};

export function testBroker(audit: (event: string, data: Record<string, string | number | boolean | null>) => void): TestBroker {
  const bearers = new Map<string, { workspace: string; launch: string; ended: boolean }>();
  let release: () => void = () => {};
  let released = new Promise<void>((r) => (release = r));
  const broker: TestBroker = {
    launches: [],
    seen: [],
    closed: [],
    releaseSse: () => {
      release();
      released = new Promise<void>((r) => (release = r));
    },
    beginLaunch({ workspace, launch, project }) {
      const bearer = `sbmcp_${randomBytes(18).toString('base64url')}`;
      const row = { workspace, launch, project, ended: false };
      broker.launches.push(row);
      bearers.set(bearer, row);
      return {
        servers: [{ id: 'linear', name: 'linear', transport: 'http', url: `http://${MCP_HOSTNAME}/mcp/linear`, headers: { Authorization: `Bearer ${bearer}` } }],
        end: () => {
          row.ended = true;
          bearers.get(bearer)!.ended = true;
        },
      };
    },
    async handle(req, res: ServerResponse, ctx) {
      const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : null;
      const path = (req.url ?? '').replace(/^\/mcp\//, '');
      broker.seen.push({ workspace: ctx.workspace, path, authorization: auth, machineHeader: (req.headers['x-sideboard-machine'] as string | undefined) ?? null, method: req.method ?? '' });
      res.on('close', () => broker.closed.push(path));
      const live = bearers.get(/^Bearer (\S+)$/.exec(auth ?? '')?.[1] ?? '');
      if (!live || live.ended || live.workspace !== ctx.workspace) {
        req.resume();
        audit('router-refused', { route: 'mcp', status: 401, reason: 'no live launch bearer for this workspace', workspace: ctx.workspace });
        res.writeHead(401).end();
        return;
      }
      if (path === 'echo') {
        let bytes = 0;
        for await (const chunk of req) bytes += (chunk as Buffer).length;
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ bytes }));
        return;
      }
      req.resume();
      if (path === 'sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        res.write('data: one\n\n');
        await released;
        if (!res.destroyed) res.end('data: two\n\n');
        return;
      }
      res.writeHead(200).end('mcp-ok');
    },
  };
  return broker;
}
