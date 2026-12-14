/**
 * Remote MCP for outside assistants: the HTTP connector host (Mac), the MCP
 * edge (its own deploy unit, `apps/edge`), and the relay's edge config. One
 * barrel so `index.ts` stays a single line for all of it.
 */
export * from './mcp/http/connector-host.js';
export { startEdgeServer, type EdgeHandle, type EdgeOptions } from './edge/server.js';
export { pemFromEnv } from './edge/protocol.js';
export { cloudflareDns, challTestSrvDns, type DnsProvider } from './relay/dns-provider.js';
export { route53Dns } from './relay/route53-dns.js';
export type { RelayEdgeConfig, EdgeSessionResponse } from './relay/edge-http.js';
