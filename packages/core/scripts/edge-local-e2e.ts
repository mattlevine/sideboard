/**
 * Local end-to-end for the MCP edge (run through scripts/mcp-edge-local-e2e.sh,
 * which starts Pebble + challtestsrv and sets NODE_EXTRA_CA_CERTS).
 *
 *   assistant (MCP SDK client, Inspector) ─https://m-….mcp.localhost:<port>─▶ edge (loopback)
 *     ─tunnel─▶ Mac (ConnectorHost → run-http.js), TLS ends here with a Pebble cert
 *   relay: account, hostname, edge credential, ACME DNS-01 TXT via challtestsrv
 *
 * Everything runs in a throwaway store (HOME / SIDEBOARD_APP_DATA set by the
 * wrapper); the agent is a fake `claude` that answers one line. Every check is
 * required: any failure exits non-zero. Writes $E2E_OUT/result.json.
 */
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { startEdgeServer } from '../src/edge/server.js';
import { ConnectorHost } from '../src/mcp/http/connector-host.js';
import type { ConnectorHostStatus } from '../src/mcp/http/connector-ipc.js';
import { RelayAccountStore } from '../src/relay/accounts.js';
import { challTestSrvDns } from '../src/relay/dns-provider.js';
import { startRelayServer } from '../src/relay/server.js';
import { updateClaudeSettings, updateIntegrationsSettings } from '../src/store/app-settings.js';
import { ensureRemoteHostCredentials } from '../src/store/device-identity.js';
import { createServer, type AddressInfo } from 'node:net';
import { analyzeCapture, consent, FrameCapture, inspector, openTls, Provider, rawTls, servedCert, timed, until } from './edge-local-e2e-lib.js';

const OUT = process.env.E2E_OUT ?? '/tmp/sb-edge-e2e';
/** Pebble's certificate lifetime in this run (the wrapper's Pebble config). Renewal is due at two thirds. */
const CERT_SECONDS = Number(process.env.E2E_CERT_SECONDS ?? 90);
const ZONE = 'mcp.localhost';
const ACME_DIRECTORY = process.env.E2E_ACME_DIRECTORY ?? 'https://localhost:14000/dir';
const DNS_MANAGEMENT = process.env.E2E_DNS_MANAGEMENT ?? 'http://127.0.0.1:8055';
const FAKE_REPLY = 'Hello from the e2e agent';
const results: Record<string, unknown> = {};
const failures: string[] = [];
const log = (line: string) => {
  console.log(line);
  appendFileSync(join(OUT, 'e2e.log'), `${line}\n`);
};
/** Record a required check. */
const check = (name: string, ok: boolean, value: unknown) => {
  results[name] = { ok, value };
  if (!ok) failures.push(name);
  log(`${ok ? '✔' : '✘'} ${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
};
const toolText = (r: unknown) => ((r as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? '').join('');
const listProjects = (c: Client) => c.callTool({ name: 'list_projects', arguments: {} }).then((r) => (r.isError ? `error: ${toolText(r)}` : 'ok'), (err: Error) => `failed: ${err.message}${err.cause ? ` (${(err.cause as Error).message ?? String(err.cause)})` : ''}`);

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'e2e.log'), '');

  // --- Relay signing key, edge, relay ------------------------------------
  const keys = generateKeyPairSync('ed25519');
  const frames = new FrameCapture();
  const edge = await startEdgeServer({
    zone: ZONE,
    relayPublicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    // Loopback only, on ports the system picks: nothing here is reachable from the network, and runs do not collide.
    host: '::1',
    tlsPort: 0,
    tunnelPort: 0,
    // What the edge forwards, byte for byte: the packet-capture proof reads this file.
    onBytes: (_host, dir, chunk, stream) => frames.add(dir, stream, chunk),
    log: (l) => log(`[edge] ${l}`),
  });
  const TLS_PORT = edge.tlsPort;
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
      acmeDirectory: ACME_DIRECTORY,
      dns: challTestSrvDns({ managementUrl: DNS_MANAGEMENT }),
      publicPort: TLS_PORT,
    },
  });
  log(`stack: edge TLS :${TLS_PORT}, tunnels :${edge.tunnelPort}, relay :${relay.port}`);

  // --- The Mac: a fake agent, signed in to the relay, Assistants + Public address on ----
  const fakeClaude = join(OUT, 'fake-claude');
  writeFileSync(
    fakeClaude,
    `#!/bin/sh\ncat >/dev/null 2>&1 </dev/null\necho '{"type":"system","subtype":"init","session_id":"e2e-session"}'\n` +
      `echo '{"type":"result","subtype":"success","is_error":false,"result":"${FAKE_REPLY}","session_id":"e2e-session","usage":{"input_tokens":1,"output_tokens":1}}'\n`,
    { mode: 0o755 },
  );
  updateClaudeSettings({ executablePath: fakeClaude });
  // Switching relays always signs out (store/remote-account-settings.test.ts), so the relay goes first.
  updateIntegrationsSettings({ remoteRelayUrl: `ws://127.0.0.1:${relay.port}/remote` });
  const MCP_PORT = await freePort();
  updateIntegrationsSettings({ remoteAccountToken: account.credential, mcpHttpEnabled: true, mcpHttpPort: MCP_PORT, mcpEdgeEnabled: true });
  // Signing in registers the Mac with the relay (host_register, which the phone host does); the public-address session only verifies.
  const enroll = new RelayAccountStore(accountsPath);
  const creds = ensureRemoteHostCredentials();
  const enrolled = enroll.authorizeHost({ accountToken: account.credential, deviceId: creds.deviceId, deviceLabel: creds.deviceLabel, hostSecret: creds.hostSecret });
  enroll.close();
  if (!enrolled.ok) throw new Error(`could not enroll the Mac: ${enrolled.message}`);
  let status: ConnectorHostStatus | null = null;
  const host = new ConnectorHost({ log: (l) => log(`[mac] ${l}`) });
  host.onChange((s) => {
    if (s.edge.state !== status?.edge.state) log(`[mac] public address: ${s.edge.state}${s.edge.error ? ` (${s.edge.error})` : ''}`);
    status = s;
  });
  const approve = async (code: string) => {
    await until(() => status?.pending.find((p) => p.code === code), 10_000, `consent card ${code}`);
    host.approve(code);
  };
  const t0 = Date.now();
  host.syncWithSettings();
  const connected = await until(() => (status?.edge.state === 'connected' ? status : null), 120_000, 'public address');
  const mcpUrl = connected.edge.url!;
  const hostname = new URL(mcpUrl).hostname;
  check('public address', new RegExp(`^https://m-[a-z2-7]{12}\\.mcp\\.localhost:${TLS_PORT}/mcp$`).test(mcpUrl), { url: mcpUrl, readyInMs: Date.now() - t0 });

  // --- TLS ends on the Mac, with the certificate Pebble issued to the Mac ---
  const firstCert = await servedCert(TLS_PORT, hostname);
  check('certificate (verified against Pebble root)', /Pebble/i.test(firstCert.issuer) && firstCert.san.includes(hostname), firstCert);

  // --- Official MCP SDK client: discovery → DCR → PKCE → approve → tools ---
  const provider = new Provider();
  const first = new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider });
  await new Client({ name: 'e2e', version: '0' }).connect(first).catch((err) => {
    if (!(err instanceof UnauthorizedError)) throw err;
  });
  const redirect = await consent(provider.authUrl!.href, mcpUrl, approve);
  await first.finishAuth(redirect.searchParams.get('code')!);
  const connect = async () => {
    const c = new Client({ name: 'e2e', version: '0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider }));
    return c;
  };
  const client = await connect();
  const tools = (await client.listTools()).tools.map((t) => t.name);
  check('SDK client signed in through the edge', redirect.searchParams.get('iss') === new URL(mcpUrl).origin && ['send_to_chat', 'wait_for_turn', 'list_board'].every((t) => tools.includes(t)), {
    iss: redirect.searchParams.get('iss'),
    tools: tools.length,
  });
  const repo = join(OUT, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.email=e2e@x', '-c', 'user.name=e2e', 'commit', '-q', '--allow-empty', '-m', 'init']);
  const added = await client.callTool({ name: 'add_project', arguments: { repoPath: repo } });
  const projects = await client.callTool({ name: 'list_projects', arguments: {} });
  const board = await client.callTool({ name: 'list_board', arguments: {} });
  check('SDK tool calls', !added.isError && toolText(projects).includes('repo') && !board.isError, { add_project: !added.isError, list_board: !board.isError });

  // --- The goal: an outside assistant runs a turn in an isolated chat and reads the reply ---
  const created = await client.callTool({ name: 'create_workspace', arguments: { sourceType: 'branch', sourceRef: 'main', repoPath: repo, title: 'e2e chat' } });
  const chatId = (JSON.parse(toolText(created) || '{}') as { id?: string }).id ?? '';
  const sent = await client.callTool({ name: 'send_to_chat', arguments: { ref: chatId, prompt: 'Say hello.' } });
  let turn: { taskState?: string; text?: string; stillRunning?: boolean } = {};
  for (let i = 0; i < 8 && (i === 0 || turn.stillRunning); i += 1) {
    turn = JSON.parse(toolText(await client.callTool({ name: 'wait_for_turn', arguments: { ref: chatId, timeoutMs: 20_000 } }))) as typeof turn;
  }
  check('send_to_chat → wait_for_turn round trip', Boolean(chatId) && !sent.isError && turn.taskState === 'completed' && (turn.text ?? '').includes(FAKE_REPLY), {
    chat: chatId,
    taskState: turn.taskState,
    text: turn.text,
  });

  // --- MCP Inspector CLI: its own OAuth (DCR, PKCE, loopback callback), then the stored token ---
  const inspectorDir = join(OUT, 'inspector');
  mkdirSync(inspectorDir, { recursive: true });
  let inspectorSignIn = '';
  const listed = await inspector(mcpUrl, inspectorDir, ['--method', 'tools/list'], (authUrl) => {
    // The person: approve on the Mac, then the browser lands on the Inspector's callback.
    void consent(authUrl, mcpUrl, approve)
      .then((back) => fetch(back).then((r) => (inspectorSignIn = `callback HTTP ${r.status}`)))
      .catch((err: Error) => (inspectorSignIn = `failed: ${err.message}`));
  });
  const listedTools = listed.status === 0 ? ((JSON.parse(listed.result || '{}') as { tools?: unknown[] }).tools?.length ?? 0) : 0;
  const called = await inspector(mcpUrl, inspectorDir, ['--stored-auth-only', '--method', 'tools/call', '--tool-name', 'list_projects']);
  check('Inspector CLI: its own OAuth through the edge, then tools', listedTools === tools.length && called.status === 0 && called.result.includes('repo'), {
    signIn: inspectorSignIn,
    toolsList: listed.status === 0 ? listedTools : listed.console.slice(-400),
    storedAuthCall: called.status === 0 ? 'ok' : called.console.slice(-400),
  });

  // --- Renewal: the Mac reissues on its own at two thirds of the lifetime, against the same ACME account ---
  const renewed = await until(async () => {
    const c = await servedCert(TLS_PORT, hostname).catch(() => null);
    return c && c.serial !== firstCert.serial ? c : null;
    // Every 2 s: each probe is a new connection, and the edge allows a Mac 120 a minute.
  }, CERT_SECONDS * 1000 + 60_000, 'a renewed certificate', 2000).catch(() => null);
  const issued = readFileSync(join(OUT, 'e2e.log'), 'utf8').match(/certificate issued for/g)?.length ?? 0;
  // A new connection gets the renewed certificate and still reaches the tools.
  const renewedClient = await connect().catch(() => null);
  const afterRenewal = renewedClient ? await listProjects(renewedClient) : 'could not connect';
  await renewedClient?.close().catch(() => {});
  check('certificate renewed (second issuance from Pebble)', Boolean(renewed) && issued >= 2 && afterRenewal === 'ok', {
    first: firstCert.serial,
    renewed: renewed?.serial ?? null,
    issuances: issued,
    afterRenewal,
    oldConnection: await listProjects(client),
  });

  // --- What the edge saw ------------------------------------------------
  frames.save(join(OUT, 'edge-frames.bin'));
  const capture = analyzeCapture(frames, ['jsonrpc', 'tools/list', 'Bearer', provider.saved!.access_token.slice(0, 16), 'HTTP/1.1', 'add_project', 'send_to_chat', FAKE_REPLY, 'oauth']);
  check('edge capture is TLS only', capture.flows > 0 && capture.notTls.length === 0 && capture.plaintextHits.length === 0, capture);

  // --- Sign-out closes the public address; signing in again brings it back ---
  const beforeSignOut = await listProjects(client);
  updateIntegrationsSettings({ remoteAccountToken: null });
  const signedOutAt = Date.now();
  host.syncWithSettings();
  await until(() => !edge.tunnelHosts().includes(hostname), 10_000, 'tunnel closed after sign-out').catch(() => null);
  const closedInMs = Date.now() - signedOutAt;
  const afterSignOut = await listProjects(client);
  updateIntegrationsSettings({ remoteAccountToken: account.credential });
  host.syncWithSettings();
  await until(() => edge.tunnelHosts().includes(hostname), 60_000, 'tunnel after signing in again');
  const again = await connect();
  const afterSignIn = await listProjects(again);
  check('sign-out closes the tunnel and the next call fails', beforeSignOut === 'ok' && closedInMs < 5000 && afterSignOut !== 'ok' && afterSignIn === 'ok', {
    beforeSignOut,
    closedInMs,
    afterSignOut,
    afterSignIn,
  });

  // --- Revoked connector ------------------------------------------------
  const token = provider.saved!.access_token;
  const grant = await until(() => status?.grants.find((g) => g.clientName === 'E2E assistant'), 5000, 'grant');
  host.revoke(grant.id);
  await until(() => !status?.grants.some((g) => g.id === grant.id), 5000, 'revoke');
  const afterRevoke = await fetch(mcpUrl, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' });
  check('revoked connector gets 401', afterRevoke.status === 401, { status: afterRevoke.status, wwwAuthenticate: afterRevoke.headers.get('www-authenticate') });

  // --- Asleep Mac (process frozen, tunnel half-open) ---------------------
  // This fixture's own child, never another process that happens to match a name.
  const pid = host.childPid();
  if (!pid) throw new Error('the HTTP MCP child is not running');
  // 1) A connection already open when the Mac falls asleep (a long wait_for_turn, say): only the keepalive notices.
  const held = await openTls(TLS_PORT, hostname);
  process.kill(pid, 'SIGSTOP');
  const openConnection = await held.request();
  const afterDrop = await timed(() => rawTls(TLS_PORT, hostname));
  process.kill(pid, 'SIGCONT');
  await until(() => edge.tunnelHosts().includes(hostname), 60_000, 'tunnel after wake');
  // 2) A new connection while the tunnel is half-open: the edge waits for OPENED, then drops the tunnel.
  process.kill(pid, 'SIGSTOP');
  const freshConnection = await timed(() => rawTls(TLS_PORT, hostname));
  const nextConnection = await timed(() => rawTls(TLS_PORT, hostname));
  process.kill(pid, 'SIGCONT');
  check(
    'asleep Mac fails fast',
    !openConnection.outcome.startsWith('answered') && openConnection.ms < 20_000 && freshConnection.outcome !== 'connected' && freshConnection.ms < 5000 && nextConnection.outcome !== 'connected' && nextConnection.ms < 1000,
    { openConnection, afterKeepaliveDrop: afterDrop, freshConnection, nextConnection },
  );
  await until(() => edge.tunnelHosts().includes(hostname), 60_000, 'tunnel after wake');
  const woke = await fetch(new URL('/.well-known/oauth-protected-resource/mcp', mcpUrl)).then((r) => r.status);
  check('woke up and reconnected', woke === 200, { prm: woke });

  // --- Offline Mac (Sideboard quit) --------------------------------------
  host.stop();
  await until(() => edge.tunnelHosts().length === 0, 10_000, 'tunnel gone');
  const offline = await timed(() => fetch(mcpUrl, { method: 'POST', body: '{}' }).then((r) => `HTTP ${r.status}`).catch((err: Error) => (err.cause as Error)?.message ?? err.message));
  check('offline Mac fails fast', !offline.outcome.startsWith('HTTP') && offline.ms < 1000, offline);

  await Promise.all([client.close(), again.close()]).catch(() => {});
  await relay.close();
  await edge.close();
  finish();
}

/** A loopback port nothing is using right now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer().listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function finish(error?: unknown): never {
  writeFileSync(join(OUT, 'result.json'), JSON.stringify({ ...results, failures, ...(error ? { error: String(error) } : {}) }, null, 2));
  if (error || failures.length) {
    log(`✘ ${failures.length} check(s) failed${failures.length ? `: ${failures.join('; ')}` : ''}${error ? ` (${error instanceof Error ? error.stack : String(error)})` : ''}`);
    process.exit(1);
  }
  log('done: every check passed');
  process.exit(0);
}

main().catch((err) => finish(err));
