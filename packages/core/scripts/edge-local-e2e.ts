/**
 * Local end-to-end for the MCP edge (run through scripts/mcp-edge-local-e2e.sh,
 * which starts Pebble + challtestsrv and sets NODE_EXTRA_CA_CERTS).
 *
 *   assistant (MCP SDK client, Inspector) ─https://m-….mcp.localhost:8443─▶ edge
 *     ─tunnel─▶ Mac (ConnectorHost → run-http.js), TLS ends here with a Pebble cert
 *   relay: account, hostname, edge credential, ACME DNS-01 TXT via challtestsrv
 *
 * Everything runs in a throwaway store (HOME / SIDEBOARD_APP_DATA set by the
 * wrapper). Writes a summary to $E2E_OUT/result.json.
 */
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { startEdgeServer } from '../src/edge/server.js';
import { ConnectorHost } from '../src/mcp/http/connector-host.js';
import type { ConnectorHostStatus } from '../src/mcp/http/connector-ipc.js';
import { RelayAccountStore } from '../src/relay/accounts.js';
import { challTestSrvDns } from '../src/relay/dns-provider.js';
import { startRelayServer } from '../src/relay/server.js';
import { updateIntegrationsSettings } from '../src/store/app-settings.js';

const OUT = process.env.E2E_OUT ?? '/tmp/sb-edge-e2e';
const ZONE = 'mcp.localhost';
const TLS_PORT = 8443;
const MCP_PORT = 8791;
const results: Record<string, unknown> = {};
const log = (line: string) => {
  console.log(line);
  appendFileSync(join(OUT, 'e2e.log'), `${line}\n`);
};
const step = (name: string, value: unknown) => {
  results[name] = value;
  log(`✔ ${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
};

async function until<T>(get: () => T | null | undefined | false, ms: number, what: string): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = get();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

class Provider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = '';
  authUrl?: URL;
  get redirectUrl() {
    return 'http://127.0.0.1:6274/oauth/callback';
  }
  get clientMetadata() {
    return { client_name: 'E2E assistant', redirect_uris: [this.redirectUrl], token_endpoint_auth_method: 'none' };
  }
  clientInformation() { return this.info; }
  saveClientInformation(i: OAuthClientInformationMixed) { this.info = i; }
  tokens() { return this.saved; }
  saveTokens(t: OAuthTokens) { this.saved = t; }
  redirectToAuthorization(u: URL) { this.authUrl = u; }
  saveCodeVerifier(v: string) { this.verifier = v; }
  codeVerifier() { return this.verifier; }
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'e2e.log'), '');
  writeFileSync(join(OUT, 'edge-frames.bin'), '');

  // --- Relay signing key, edge, relay ------------------------------------
  const keys = generateKeyPairSync('ed25519');
  const edge = await startEdgeServer({
    zone: ZONE,
    relayPublicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    host: '::',
    tlsPort: TLS_PORT,
    tunnelPort: 0,
    // What the edge forwards, byte for byte: the packet-capture proof reads this file.
    onBytes: (_host, dir, chunk, stream) => frameCapture(dir, stream, chunk),
    log: (l) => log(`[edge] ${l}`),
  });
  const accountsPath = join(OUT, 'relay-accounts.sqlite');
  const store = new RelayAccountStore(accountsPath);
  const account = store.signIn({ issuer: 'github', subject: 'e2e', email: 'e2e@example.test', emailVerified: true });
  store.close();
  const relay = await startRelayServer({
    port: 0,
    host: '127.0.0.1',
    skipSocketMode: true,
    accountsPath,
    onLog: (l) => log(`[relay] ${l}`),
    edge: {
      zone: ZONE,
      tunnelUrl: `ws://[::1]:${edge.tunnelPort}/tunnel`,
      signingKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      acmeDirectory: 'https://localhost:14000/dir',
      dns: challTestSrvDns({ managementUrl: 'http://127.0.0.1:8055' }),
      publicPort: TLS_PORT,
    },
  });
  step('stack', { edgeTls: TLS_PORT, edgeTunnel: edge.tunnelPort, relay: relay.port });

  // --- The Mac: signed in to the relay, Assistants + Public address on ----
  // Switching relays always signs out (store/remote-account-settings.test.ts), so the relay goes first.
  updateIntegrationsSettings({ remoteRelayUrl: `ws://127.0.0.1:${relay.port}/remote` });
  updateIntegrationsSettings({
    remoteAccountToken: account.credential,
    mcpHttpEnabled: true,
    mcpHttpPort: MCP_PORT,
    mcpEdgeEnabled: true,
  });
  let status: ConnectorHostStatus | null = null;
  const host = new ConnectorHost({ log: (l) => log(`[mac] ${l}`) });
  host.onChange((s) => {
    if (s.edge.state !== status?.edge.state) log(`[mac] public address: ${s.edge.state}${s.edge.error ? ` (${s.edge.error})` : ''}`);
    status = s;
  });
  const t0 = Date.now();
  host.syncWithSettings();
  const connected = await until(() => (status?.edge.state === 'connected' ? status : null), 120_000, 'public address');
  const mcpUrl = connected.edge.url!;
  const hostname = new URL(mcpUrl).hostname;
  step('public address', { url: mcpUrl, readyInMs: Date.now() - t0 });

  // --- TLS ends on the Mac, with the certificate Pebble issued to the Mac ---
  const peer = await new Promise<{ subject: string; issuer: string; san: string }>((resolve, reject) => {
    const s = connect({ host: '::1', port: TLS_PORT, servername: hostname }, () => {
      const c = s.getPeerCertificate();
      resolve({ subject: String(c.subject?.CN ?? ''), issuer: String(c.issuer?.CN ?? ''), san: String(c.subjectaltname ?? '') });
      s.end();
    });
    s.on('error', reject);
  });
  step('certificate (verified against Pebble root)', peer);

  // --- Official MCP SDK client: discovery → DCR → PKCE → approve → tools ---
  const provider = new Provider();
  const first = new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider });
  await new Client({ name: 'e2e', version: '0' }).connect(first).catch((err) => {
    if (!(err instanceof UnauthorizedError)) throw err;
  });
  const page = await fetch(provider.authUrl!, { redirect: 'manual' });
  const cookie = (page.headers.get('set-cookie') ?? '').split(';')[0]!;
  const code = (await page.text()).match(/[A-Z2-9]{4}-[A-Z2-9]{4}/)![0];
  const pending = await until(() => status?.pending.find((p) => p.code === code), 10_000, 'consent card');
  step('consent card on the Mac', { code: pending.code, app: pending.clientName, returnsTo: pending.redirectHost });
  host.approve(code);
  let location = '';
  for (let i = 0; i < 50 && !location; i += 1) {
    const w = await fetch(new URL(`/authorize/wait?code=${code}`, mcpUrl), { headers: { cookie }, redirect: 'manual' });
    if (w.status === 302) location = w.headers.get('location') ?? '';
    else await new Promise((r) => setTimeout(r, 200));
  }
  const redirect = new URL(location);
  await first.finishAuth(redirect.searchParams.get('code')!);
  const client = new Client({ name: 'e2e', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider }));
  const tools = (await client.listTools()).tools.map((t) => t.name);
  step('SDK client signed in through the edge', { iss: redirect.searchParams.get('iss'), tools: tools.length });
  const repo = join(OUT, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.email=e2e@x', '-c', 'user.name=e2e', 'commit', '-q', '--allow-empty', '-m', 'init']);
  const added = await client.callTool({ name: 'add_project', arguments: { repoPath: repo } });
  const projects = await client.callTool({ name: 'list_projects', arguments: {} });
  const board = await client.callTool({ name: 'list_board', arguments: {} });
  step('SDK tool calls', {
    add_project: !added.isError,
    list_projects: JSON.stringify(projects.content).includes('repo'),
    list_board: !board.isError,
  });
  const token = provider.saved!.access_token;

  // --- MCP Inspector CLI over the same public address --------------------
  // Async: the edge, relay, and Mac host share this process and must keep serving.
  const inspector = (args: string[]) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn('npx', ['-y', '@modelcontextprotocol/inspector', '--cli', mcpUrl, '--transport', 'http', '--header', `Authorization: Bearer ${token}`, ...args], { cwd: '/tmp/sb-inspector' });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
  mkdirSync('/tmp/sb-inspector', { recursive: true });
  const listed = await inspector(['--method', 'tools/list']);
  const called = await inspector(['--method', 'tools/call', '--tool-name', 'list_projects']);
  step('Inspector CLI through the edge', {
    toolsList: listed.status === 0 ? (JSON.parse(listed.stdout) as { tools: unknown[] }).tools.length : listed.stderr.slice(-300),
    listProjects: called.status === 0 && called.stdout.includes('repo'),
  });

  // --- What the edge saw ------------------------------------------------
  step('edge capture', analyzeCapture(['jsonrpc', 'tools/list', 'Bearer', token.slice(0, 16), 'HTTP/1.1', 'add_project', 'oauth']));

  // --- Revoked connector ------------------------------------------------
  const grant = connected.grants[0] ?? (await until(() => status?.grants[0], 5000, 'grant'));
  host.revoke(grant.id);
  await until(() => (status?.grants.length === 0 ? true : null), 5000, 'revoke');
  const afterRevoke = await fetch(mcpUrl, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' });
  step('revoked connector', { status: afterRevoke.status, wwwAuthenticate: afterRevoke.headers.get('www-authenticate') });

  // --- Asleep Mac (process frozen, tunnel half-open) ---------------------
  const pid = Number(execFileSync('pgrep', ['-f', `run-http.js --port ${MCP_PORT}`], { encoding: 'utf8' }).trim().split('\n')[0]);
  // 1) A connection already open when the Mac falls asleep (a long wait_for_turn, say): only the keepalive notices.
  const held = await openTls(hostname);
  process.kill(pid, 'SIGSTOP');
  const openConnection = await held.request();
  const afterDrop = await timed(() => rawTls(hostname));
  process.kill(pid, 'SIGCONT');
  await until(() => edge.tunnelHosts().includes(hostname), 60_000, 'tunnel after wake');
  // 2) A new connection while the tunnel is half-open: the edge waits for OPENED, then drops the tunnel.
  process.kill(pid, 'SIGSTOP');
  const freshConnection = await timed(() => rawTls(hostname));
  const nextConnection = await timed(() => rawTls(hostname));
  step('asleep Mac', { openConnection, afterKeepaliveDrop: afterDrop, freshConnection, nextConnection, tunnels: edge.tunnelHosts() });
  process.kill(pid, 'SIGCONT');
  await until(() => edge.tunnelHosts().includes(hostname), 60_000, 'tunnel after wake');
  const woke = await fetch(new URL('/.well-known/oauth-protected-resource/mcp', mcpUrl)).then((r) => r.status);
  step('woke up', { reconnected: true, prm: woke });

  // --- Offline Mac (Sideboard quit) --------------------------------------
  host.stop();
  await until(() => (edge.tunnelHosts().length === 0 ? true : null), 10_000, 'tunnel gone');
  step('offline Mac', await timed(() => fetch(mcpUrl, { method: 'POST', body: '{}' }).then((r) => `HTTP ${r.status}`).catch((err: Error) => (err.cause as Error)?.message ?? err.message)));

  await client.close().catch(() => {});
  await relay.close();
  await edge.close();
  writeFileSync(join(OUT, 'result.json'), JSON.stringify(results, null, 2));
  log('done');
}

async function timed(fn: () => Promise<string>): Promise<{ outcome: string; ms: number }> {
  const started = Date.now();
  const outcome = await fn();
  return { outcome: outcome.split('\n')[0]!.replace(/^.*SSL routines:/, '').slice(0, 100), ms: Date.now() - started };
}

/** A TLS connection opened now; `request()` later sends one HTTP request and reports how it ended and when. */
async function openTls(servername: string): Promise<{ request(): Promise<{ outcome: string; ms: number }> }> {
  const s = connect({ host: '::1', port: TLS_PORT, servername });
  await new Promise<void>((resolve, reject) => {
    s.once('secureConnect', () => resolve());
    s.once('error', reject);
  });
  return {
    request: () =>
      timed(
        () =>
          new Promise<string>((resolve) => {
            let got = '';
            s.on('data', (d) => (got += d));
            s.once('error', (err) => resolve(err.message));
            s.once('close', () => resolve(got ? `answered: ${got.split('\r\n')[0]}` : 'closed without an answer'));
            s.write(`GET /.well-known/oauth-protected-resource/mcp HTTP/1.0\r\nHost: ${servername}:${TLS_PORT}\r\n\r\n`);
          }),
      ),
  };
}

/** Fresh TLS connection to the edge: 'connected' or the error / close it got. */
function rawTls(servername: string): Promise<string> {
  return new Promise((resolve) => {
    const s = connect({ host: '::1', port: TLS_PORT, servername });
    s.once('secureConnect', () => {
      resolve('connected');
      s.destroy();
    });
    s.once('error', (err) => resolve(err.message));
    s.once('close', () => resolve('closed before TLS finished'));
  });
}

// The capture is [dir][u32 stream][u32 length][bytes]…: everything the edge forwarded, tagged by stream and direction.
function frameCapture(dir: 'in' | 'out', stream: number, chunk: Buffer): void {
  const head = Buffer.alloc(9);
  head.write(dir === 'in' ? 'I' : 'O', 0);
  head.writeUInt32BE(stream, 1);
  head.writeUInt32BE(chunk.length, 5);
  appendFileSync(join(OUT, 'edge-frames.bin'), Buffer.concat([head, chunk]));
}

/** Reassemble each stream and direction, then walk it as TLS records. Anything else is a failure. */
function analyzeCapture(markers: string[]) {
  const raw = readFileSync(join(OUT, 'edge-frames.bin'));
  const flows = new Map<string, Buffer[]>();
  for (let p = 0; p + 9 <= raw.length; ) {
    const key = `${raw.readUInt32BE(p + 1)}${raw.toString('ascii', p, p + 1)}`;
    const len = raw.readUInt32BE(p + 5);
    flows.set(key, [...(flows.get(key) ?? []), raw.subarray(p + 9, p + 9 + len)]);
    p += 9 + len;
  }
  const NAMES: Record<number, string> = { 20: 'change_cipher_spec', 21: 'alert', 22: 'handshake', 23: 'application_data' };
  const records: Record<string, number> = {};
  const problems: string[] = [];
  let bytes = 0;
  for (const [key, parts] of flows) {
    const buf = Buffer.concat(parts);
    bytes += buf.length;
    let p = 0;
    while (p + 5 <= buf.length) {
      const type = buf[p]!;
      const version = buf.readUInt16BE(p + 1);
      const len = buf.readUInt16BE(p + 3);
      if (!NAMES[type] || (version !== 0x0303 && version !== 0x0301) || len > 16384 + 256) {
        problems.push(`${key}@${p}: not a TLS record (0x${type.toString(16)})`);
        break;
      }
      records[NAMES[type]!] = (records[NAMES[type]!] ?? 0) + 1;
      p += 5 + len;
    }
    // A flow may end mid-record only if the connection was cut; report it.
    if (p !== buf.length && !problems.some((x) => x.startsWith(key))) problems.push(`${key}: ${buf.length - p} trailing bytes`);
  }
  const all = Buffer.concat([...flows.values()].flat());
  return {
    flows: flows.size,
    bytes,
    tlsRecords: records,
    notTls: problems,
    plaintextHits: markers.filter((m) => all.includes(Buffer.from(m))),
    sha256: createHash('sha256').update(all).digest('hex').slice(0, 16),
  };
}

main().catch((err) => {
  log(`✘ ${err instanceof Error ? err.stack : String(err)}`);
  writeFileSync(join(OUT, 'result.json'), JSON.stringify({ ...results, error: String(err) }, null, 2));
  process.exit(1);
});
