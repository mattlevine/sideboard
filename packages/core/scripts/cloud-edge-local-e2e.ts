/**
 * S3b's local end-to-end (docs/system/self-hosted-cloud.md §16 S3b): the MCP
 * edge test (`scripts/mcp-edge-local-e2e.sh --cloud`, Pebble + challtestsrv),
 * extended with a cloud host.
 *
 *   assistant (MCP SDK client, MCP Inspector) ─https://m-….mcp.localhost:<port>/mcp─▶ edge (loopback)
 *     ─tunnel─▶ connector child (real process, TLS ends here) ─IPC─▶ cloud host (trusted)
 *   relay: the cloud device's own name and credential, ACME DNS-01 TXT via challtestsrv
 *   phone: an enrolled client that approves consent; the owner Mac is off
 *
 * The child runs through the direct launcher here (this Mac is not Linux); its
 * isolation is the Docker e2e (connector-isolation-e2e.test.ts). Canary
 * secrets only; nothing public. Writes $E2E_OUT/result.json; any failed check
 * exits non-zero.
 */
import { generateKeyPairSync } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { startEdgeServer } from '../src/edge/server.js';
import { challTestSrvDns, type DnsProvider } from '../src/relay/dns-provider.js';
import { pushSecrets, resumeSession, lockCloud } from '../src/cloud/client/client-flows.js';
import { answerConsent, openConsentAsks, revokeConnector, setAssistants } from '../src/cloud/client/assistants.js';
import type { CloudClient } from '../src/cloud/client/cloud-client.js';
import { lockResultText } from '../src/cloud/client/client-state.js';
import { ConnectorRunner, directLauncher } from '../src/cloud/host/connector-launch.js';
import type { CloudHost } from '../src/cloud/host/cloud-host.js';
import { startCloudStack, until as untilSync } from '../src/cloud/testing/cloud-stack.js';
import { addPhone, approveAsOwner } from '../src/cloud/testing/flows.js';
import { startPool } from '../src/cloud/testing/pool-stack.js';
import { analyzeCapture, FrameCapture, inspector, Provider, rawTls, servedCert, timed, until } from './edge-local-e2e-lib.js';

const OUT = process.env.E2E_OUT ?? '/tmp/sb-cloud-edge-e2e';
const ZONE = 'mcp.localhost';
const ACME_DIRECTORY = process.env.E2E_ACME_DIRECTORY ?? 'https://localhost:14000/dir';
const DNS_MANAGEMENT = process.env.E2E_DNS_MANAGEMENT ?? 'http://127.0.0.1:8055';
const CHILD = process.env.E2E_CONNECTOR_CHILD ?? '';
const results: Record<string, unknown> = {};
const failures: string[] = [];
const log = (line: string) => {
  console.log(line);
  appendFileSync(join(OUT, 'e2e.log'), `${line}\n`);
};
/** A required check, keyed by its S3b checklist number for the checks table. */
const check = (name: string, ok: boolean, value: unknown) => {
  results[name] = { ok, value };
  if (!ok) failures.push(name);
  log(`${ok ? '✔' : '✘'} ${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
};
const toolJson = (r: unknown) => {
  const text = ((r as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? '').join('');
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { text };
  }
};

/** The person: read the browser page's code, pick it on the phone, approve, and follow the page to the redirect. */
async function consentOnPhone(phone: CloudClient, authUrl: string, origin: string): Promise<URL> {
  const page = await fetch(authUrl, { redirect: 'manual' });
  const cookie = (page.headers.get('set-cookie') ?? '').split(';')[0]!;
  const html = await page.text();
  const code = html.match(/letter-spacing:\.1em">([A-Z2-9]{4}-[A-Z2-9]{4})</)?.[1];
  const wait = html.match(/url=([^"]+)"/)?.[1]?.replace(/&amp;/g, '&');
  if (!code || !wait) throw new Error(`no sign-in code on the page (HTTP ${page.status}): ${html.slice(0, 200)}`);
  const askId = decodeURIComponent(wait.split('request=')[1] ?? '');
  const ask = await until(async () => {
    await phone.catchUp();
    return openConsentAsks(phone).find((a) => a.askId === askId);
  }, 15_000, 'consent card on the phone');
  if (!ask.codes.includes(code)) throw new Error('the phone does not show the browser’s code');
  const answered = await answerConsent(phone, askId, 'allow', code);
  if (!answered.ok) throw new Error(answered.message);
  for (let i = 0; i < 50; i++) {
    const w = await fetch(new URL(wait, origin), { headers: { cookie }, redirect: 'manual' });
    if (w.status === 302) return new URL(w.headers.get('location') ?? '');
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('the sign-in page never redirected');
}

function grepTree(dir: string, needle: string): string[] {
  const hits: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return hits;
  }
  for (const name of names) {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) hits.push(...grepTree(path, needle));
    else if (st.size < 50_000_000 && readFileSync(path).includes(needle)) hits.push(path);
  }
  return hits;
}

async function main(): Promise<void> {
  if (!CHILD) throw new Error('E2E_CONNECTOR_CHILD (the bundled connector child) is required');
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'e2e.log'), '');

  // --- Edge, relay (with the edge), and the DNS writes the relay makes ---
  const keys = generateKeyPairSync('ed25519');
  const frames = new FrameCapture();
  const edge = await startEdgeServer({
    zone: ZONE,
    relayPublicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    host: '::1',
    tlsPort: 0,
    tunnelPort: 0,
    onBytes: (_host, dir, chunk, stream) => frames.add(dir, stream, chunk),
    log: (l) => log(`[edge] ${l}`),
  });
  const txtNames: string[] = [];
  const dns = challTestSrvDns({ managementUrl: DNS_MANAGEMENT });
  const recording: DnsProvider = {
    setTxt: (name, value) => (txtNames.push(name), dns.setTxt(name, value)),
    clearTxt: (name) => (txtNames.push(name), dns.clearTxt(name)),
  };
  const stack = await startCloudStack({
    edge: {
      zone: ZONE,
      tunnelUrl: `ws://[::1]:${edge.tunnelPort}/tunnel`,
      signingKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      acmeDirectory: ACME_DIRECTORY,
      dns: recording,
      publicPort: edge.tlsPort,
    },
  });
  const relayOrigin = stack.origin;
  log(`stack: edge TLS :${edge.tlsPort}, tunnels :${edge.tunnelPort}, relay ${relayOrigin}`);

  // --- The cloud host, the owner Mac (then off), a phone, the pool on a fake Fly ---
  const start = async () => {
    const h = await stack.startHost({ connector: { waitPollMs: 100 } });
    await untilSync(() => h.relayMerged, 10_000, 'relay merged');
    return h;
  };
  let host: CloudHost = await start();
  const { mac, result } = await approveAsOwner(stack);
  if (!result.ok) throw new Error('owner approval failed');
  await untilSync(() => !host.hold, 10_000, 'attested');
  const phone = await addPhone(stack, mac);
  await pushSecrets(mac, [{ id: 'env:A', project: '/Users/someone/Projects/alpha', name: 'A_KEY', kind: 'env', version: 1, value: 'SBX_CANARY_e2e_alpha', cloudOnly: true }]);
  const pool = await startPool(stack, { harness: (p) => [process.execPath, '-e', `setTimeout(() => {}, ${p.includes('hold') ? 120_000 : 100})`] });
  // The Mac is off from here on.
  mac.close();
  const runnerFor = (h: CloudHost, issue?: ConstructorParameters<typeof ConnectorRunner>[1]['issue']) => {
    const r = new ConnectorRunner(h, { launcher: directLauncher(CHILD), relayOrigin, pollMs: 250, log: (l) => log(`[cloud] ${l}`), ...(issue ? { issue } : {}) });
    r.start();
    return r;
  };
  let runner = runnerFor(host);

  // --- Off by default: no name, no tunnel ---
  const rowsBefore = edge.tunnelHosts().length;
  check('13: off by default (no tunnel, no edge name)', rowsBefore === 0 && runner.status.state === 'off', { tunnels: rowsBefore, runner: runner.status.state });

  // --- Assistants on from the phone: the host's own name, certificate, tunnel ---
  const t0 = Date.now();
  const on = await setAssistants(phone, { on: true });
  if (on.view !== 'applied') throw new Error(`assistants on: ${on.view} ${on.reason ?? ''}`);
  await until(() => (runner.status.state === 'serving' && edge.tunnelHosts().length === 1 ? true : null), 120_000, 'connector serving');
  const mcpUrl = runner.status.url!;
  const hostname = new URL(mcpUrl).hostname;
  const origin = new URL(mcpUrl).origin;
  check('1: the cloud host’s own public address', new RegExp(`^https://m-[a-z2-7]{12}\\.mcp\\.localhost:${edge.tlsPort}/mcp$`).test(mcpUrl), { url: mcpUrl, readyInMs: Date.now() - t0 });
  const cert = await servedCert(edge.tlsPort, hostname);
  check('8: TLS ends on the cloud host with its Pebble certificate', /Pebble/i.test(cert.issuer) && cert.san.includes(hostname), cert);

  // --- Check 1: the official MCP SDK client, consent on the phone, then the steering loop ---
  const provider = new Provider();
  const first = new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider });
  await new Client({ name: 'e2e', version: '0' }).connect(first).catch((err) => {
    if (!(err instanceof UnauthorizedError)) throw err;
  });
  const redirect = await consentOnPhone(phone, provider.authUrl!.href, origin);
  await first.finishAuth(redirect.searchParams.get('code')!);
  const connect = async () => {
    const c = new Client({ name: 'e2e', version: '0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider }));
    return c;
  };
  const client = await connect();
  const tools = (await client.listTools()).tools.map((t) => t.name);
  const board = toolJson(await client.callTool({ name: 'read_board', arguments: {} }));
  const project = (board.projects as { id: string }[])[0]!.id;
  const made = toolJson(await client.callTool({ name: 'create_workspace', arguments: { project, repo: 'acme/app', title: 'From claude.ai' } }));
  const ws = String(made.id);
  const sent = toolJson(await client.callTool({ name: 'send_to_chat', arguments: { workspaceId: ws, text: 'Find the bug.' } }));
  const waited = toolJson(await client.callTool({ name: 'wait_for_turn', arguments: { workspaceId: ws, timeoutSeconds: 30 } }));
  const board2 = toolJson(await client.callTool({ name: 'read_board', arguments: {} }));
  const followUp = toolJson(await client.callTool({ name: 'send_to_chat', arguments: { workspaceId: ws, text: 'Add a test.' } }));
  const grant = host.connector.auth.listGrants()[0]!;
  const calls = host.store.audit().filter((a) => a.event === 'connector-call');
  check(
    '1: steering a cloud workspace with the Mac off (SDK client through the edge)',
    redirect.searchParams.get('iss') === origin &&
      tools.includes('create_workspace') &&
      sent.outcome === 'applied' &&
      waited.outcome === 'completed' &&
      Object.keys(waited).length === 7 &&
      (board2.workspaces as { id: string }[]).some((w) => w.id === ws) &&
      followUp.outcome === 'applied' &&
      calls.length >= 6 &&
      calls.every((c) => c.data.principal === `connector:${grant.id}`) &&
      grant.approvedBy === phone.device.publicKey,
    { tools: tools.length, workspace: ws, wait: waited, audited: calls.length, grant: grant.id },
  );

  // --- The MCP Inspector: its own OAuth through the edge, consent on the phone ---
  const inspectorDir = join(OUT, 'inspector');
  mkdirSync(inspectorDir, { recursive: true });
  let inspectorSignIn = '';
  const listed = await inspector(mcpUrl, inspectorDir, ['--method', 'tools/list'], (authUrl) => {
    void consentOnPhone(phone, authUrl, origin)
      .then((back) => fetch(back).then((r) => (inspectorSignIn = `callback HTTP ${r.status}`)))
      .catch((err: Error) => (inspectorSignIn = `failed: ${err.message}`));
  });
  const listedTools = listed.status === 0 ? ((JSON.parse(listed.result || '{}') as { tools?: unknown[] }).tools?.length ?? 0) : 0;
  const called = await inspector(mcpUrl, inspectorDir, ['--stored-auth-only', '--method', 'tools/call', '--tool-name', 'read_board']);
  check('1: the MCP Inspector signs in through the edge (consent on the phone) and calls a tool', listedTools === tools.length && called.status === 0 && called.result.includes(ws), {
    signIn: inspectorSignIn,
    toolsList: listed.status === 0 ? listedTools : listed.console.slice(-400),
    call: called.status === 0 ? 'ok' : called.console.slice(-400),
  });

  // --- Check 10: #566's unauthenticated limits, by client address through the edge ---
  const statuses: number[] = [];
  for (let i = 0; i < 14; i++) statuses.push((await fetch(`${origin}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'x', redirect_uris: ['http://127.0.0.1:1/cb'] }) })).status);
  const big = await fetch(`${origin}/mcp`, { method: 'POST', body: 'x'.repeat(1024 * 1024 + 10) });
  check('10: public-address limits on the cloud host (per source through the edge, body cap)', statuses.includes(429) && big.status === 413, { register: statuses, oversize: big.status });

  // --- Check 3 through the edge: a revoke from the phone during wait_for_turn ---
  await client.callTool({ name: 'send_to_chat', arguments: { workspaceId: ws, text: 'hold on' } });
  const waiting = fetch(mcpUrl, {
    method: 'POST',
    headers: { authorization: `Bearer ${provider.saved!.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'wait_for_turn', arguments: { workspaceId: ws, timeoutSeconds: 45 } } }),
  });
  await new Promise((r) => setTimeout(r, 500));
  const revokedAt = Date.now();
  const revoked = await revokeConnector(phone, grant.id);
  const waitedRes = await waiting;
  check('3: revoke during wait_for_turn through the edge: 401 within 5 s, acknowledged by the host', waitedRes.status === 401 && Date.now() - revokedAt < 5000 && revoked.state === 'revoked-on-host', {
    status: waitedRes.status,
    ms: Date.now() - revokedAt,
    phone: revoked.state,
  });

  // --- Check 8: what the edge saw, where the key is, what the relay wrote ---
  frames.save(join(OUT, 'edge-frames.bin'));
  const capture = analyzeCapture(frames, ['jsonrpc', 'tools/list', 'Bearer', provider.saved!.access_token.slice(0, 16), 'HTTP/1.1', 'create_workspace', 'send_to_chat', 'Find the bug', 'oauth']);
  const keyDir = join(stack.dataDir, 'connector-acme', hostname);
  const keyFile = readdirSync(keyDir).map((d) => join(keyDir, d, 'key.pem'))[0]!;
  const keyPem = readFileSync(keyFile, 'utf8');
  const keyLine = keyPem.split('\n')[1]!;
  const keyHits = grepTree(stack.dir, keyLine).filter((p) => !p.startsWith(stack.dataDir));
  const outHits = grepTree(OUT, keyLine);
  check('8: the edge saw TLS records only', capture.flows > 0 && capture.notTls.length === 0 && capture.plaintextHits.length === 0, capture);
  check('8: the certificate’s key exists only on the host', keyHits.length === 0 && outHits.length === 0, { keyFile: keyFile.replace(stack.dir, '<stack>'), elsewhere: keyHits.concat(outHits) });
  check('8: the relay wrote only that name’s _acme-challenge TXT', txtNames.length > 0 && txtNames.every((n) => n === `_acme-challenge.${hostname}`), { names: [...new Set(txtNames)] });

  // --- Check 7: a cold restart with no device online, then attest; then a child that cannot start ---
  await client.close().catch(() => {});
  phone.close();
  runner.close();
  host = await start();
  runner = runnerFor(host);
  await until(() => (runner.status.state === 'serving' && edge.tunnelHosts().includes(hostname) ? true : null), 60_000, 'connector in hold');
  const held = await fetch(`${origin}/.well-known/oauth-authorization-server`);
  const heldBody = await held.text();
  check('7: cold restart, no device online: TLS completes and the host answers 503 with Retry-After 30', host.hostState === 'hold' && held.status === 503 && held.headers.get('retry-after') === '30' && heldBody === 'Your cloud host is waiting for one of your devices.', {
    state: host.hostState,
    status: held.status,
    retryAfter: held.headers.get('retry-after'),
    body: heldBody,
  });
  await resumeSession(phone);
  await untilSync(() => !host.hold, 10_000, 'attested after restart');
  const afterAttest = await fetch(`${origin}/.well-known/oauth-authorization-server`);
  check('7: after the phone attests, requests work', afterAttest.status === 200, { status: afterAttest.status });
  // The child cannot start (no certificate: its key is gone and issuance never finishes): no TLS answer for the name.
  runner.close();
  await until(() => (!edge.tunnelHosts().includes(hostname) ? true : null), 10_000, 'tunnel closed');
  rmSync(join(stack.dataDir, 'connector-acme'), { recursive: true, force: true });
  runner = runnerFor(host, () => new Promise(() => {}));
  await new Promise((r) => setTimeout(r, 3000));
  const dropped = await timed(() => rawTls(edge.tlsPort, hostname));
  check('7: with the certificate withheld the child opens no tunnel, and the edge drops the ClientHello', dropped.outcome !== 'connected' && !edge.tunnelHosts().includes(hostname), dropped);
  runner.close();
  rmSync(join(stack.dataDir, 'connector-acme'), { recursive: true, force: true });

  // --- Lock: the tunnel closes and the host says so ---
  runner = runnerFor(host);
  await until(() => (runner.status.state === 'serving' && edge.tunnelHosts().includes(hostname) ? true : null), 120_000, 'connector serving again');
  const lockAt = Date.now();
  const locked = await lockCloud(phone, { hostWaitMs: 5000 });
  // Closed before Lock returns: the host signs "tunnel closed" only after the child exited (no waiting here).
  const closedAtReturn = !edge.tunnelHosts().includes(hostname);
  const lockText = lockResultText(locked);
  check('12: Lock reports the assistant address as its own, third result: the host-signed closure, and the relay’s credential expiry', typeof locked.edgeReachableUntil === 'number' && locked.connector?.tunnelClosed === true && /Assistant address closed, confirmed by your cloud host; 1 assistant grant revoked/.test(lockText.join(' ')), {
    connector: locked.connector,
    edgeReachableUntil: locked.edgeReachableUntil,
    text: lockText,
  });
  check('Lock closes the tunnel before it returns, and the host-confirmed statement says so', locked.hostConfirmed && closedAtReturn && Boolean((phone.lockStatement as { connector?: { tunnelClosed?: boolean } } | null)?.connector?.tunnelClosed), {
    closedAtReturn,
    third: lockText[lockText.length - 1],
    edgeReachableUntil: locked.edgeReachableUntil ?? null,
    hostConfirmed: locked.hostConfirmed,
    tunnelClosedInMs: Date.now() - lockAt,
    statement: (phone.lockStatement as { connector?: unknown } | null)?.connector ?? null,
  });

  runner.close();
  await pool.close();
  await stack.close();
  await edge.close();
  finish();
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
