import { pemFromEnv, startEdgeServer } from '@sideboard-ai/core';

/**
 * Sideboard MCP edge (Fly app `sideboard-mcp-edge`, see fly.toml).
 *
 * Env:
 *   SIDEBOARD_EDGE_ZONE              Hostnames routed here: m-<12 base32>.<zone> (e.g. mcp.example.com)
 *   SIDEBOARD_EDGE_RELAY_PUBLIC_KEY  The relay's Ed25519 public key, PEM (or base64 of the PEM)
 *   SIDEBOARD_EDGE_TLS_PORT          Raw TLS passthrough listener (Fly maps public 443 here, handlers = ['proxy_proto'])
 *   SIDEBOARD_EDGE_TUNNEL_PORT       Mac tunnels (WebSocket /tunnel) and /health; Fly terminates TLS in front
 *   SIDEBOARD_EDGE_PROXY_PROTOCOL    1 when a PROXY v1 header precedes each TLS connection (Fly proxy_proto)
 *   HOST                             bind address (default ::)
 *
 * The edge holds no certificate for any Mac and never decrypts their traffic.
 * One machine: tunnels live in this process's memory.
 */
async function main(): Promise<void> {
  const zone = process.env.SIDEBOARD_EDGE_ZONE?.trim();
  const key = process.env.SIDEBOARD_EDGE_RELAY_PUBLIC_KEY?.trim();
  if (!zone || !key) throw new Error('SIDEBOARD_EDGE_ZONE and SIDEBOARD_EDGE_RELAY_PUBLIC_KEY are required');
  const handle = await startEdgeServer({
    zone,
    relayPublicKey: pemFromEnv(key),
    host: process.env.HOST?.trim() || '::',
    tlsPort: Number(process.env.SIDEBOARD_EDGE_TLS_PORT || 4443),
    tunnelPort: Number(process.env.SIDEBOARD_EDGE_TUNNEL_PORT || 8080),
    proxyProtocol: process.env.SIDEBOARD_EDGE_PROXY_PROTOCOL === '1',
    log: (line) => console.log(line),
  });
  const stop = () => void handle.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
