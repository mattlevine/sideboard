import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { pushSecrets } from '../client/client-flows.js';
import { answerConsent, openConsentAsks, setAssistants } from '../client/assistants.js';
import type { CloudClient } from '../client/cloud-client.js';
import { createConnectorFront, type ConnectorFront } from '../connector/front.js';
import type { HarnessCommand } from '../workspace/workspace-host.js';
import { startCloudStack, until, type CloudStack } from './cloud-stack.js';
import { addPhone, approveAsOwner } from './flows.js';
import { startPool } from './pool-stack.js';

/**
 * S3b in one process (docs/system/self-hosted-cloud.md §16 S3b): a real relay,
 * the cloud host with its pool on a fake Fly (real single-workspace hosts), the
 * owner Mac and a phone as enrolled clients, and the connector's front (the
 * child's HTTP layer) on loopback forwarding to the host's handler. The owner
 * Mac's session is closed after setup unless a test opens it: the Mac is off.
 * Canary secrets only.
 */

export const REDIRECT = 'http://127.0.0.1:6274/oauth/callback';
export const PROJECT_A = '/Users/someone/Projects/alpha';
export const PROJECT_B = '/Users/someone/Projects/beta';

export type ConnectorEnv = {
  stack: CloudStack;
  mac: CloudClient;
  phone: CloudClient;
  pool: Awaited<ReturnType<typeof startPool>>;
  front: ConnectorFront;
  origin: string;
  mcpUrl: string;
  close(): Promise<void>;
};

export async function connectorEnv(opts: { clock?: { skew: number }; harness?: HarnessCommand; relayFeatures?: string[]; dailyCreates?: number; maxMachines?: number; on?: boolean } = {}): Promise<ConnectorEnv> {
  const stack = await startCloudStack();
  await stack.startHost({ ...(opts.clock ? { now: () => Date.now() + opts.clock!.skew } : {}), connector: { relayFeatures: async () => opts.relayFeatures ?? ['device-kinds', 'enroll', 'log-kinds-open'], waitPollMs: 50 } });
  await until(() => stack.host.relayMerged, 5000, 'merged');
  const { mac, result } = await approveAsOwner(stack);
  if (!result.ok) throw new Error('owner approval failed');
  await until(() => !stack.host.hold, 5000, 'attested');
  const phone = await addPhone(stack, mac);
  // Two projects the host knows, from pushed (canary) keys.
  await pushSecrets(mac, [
    { id: 'env:A', project: PROJECT_A, name: 'A_KEY', kind: 'env', version: 1, value: `SBX_A_${randomBytes(6).toString('hex')}`, cloudOnly: true },
    { id: 'env:B', project: PROJECT_B, name: 'B_KEY', kind: 'env', version: 1, value: `SBX_B_${randomBytes(6).toString('hex')}`, cloudOnly: true },
  ]);
  const pool = await startPool(stack, { ...(opts.harness ? { harness: opts.harness } : {}), limits: { maxMachines: opts.maxMachines ?? 10, maxCreatesPerHour: 60 } });
  const front = createConnectorFront((req) => stack.host.connector.handle({ ...req, reqId: 1 }));
  await new Promise<void>((r) => front.server.listen(0, '127.0.0.1', () => r()));
  const origin = `http://127.0.0.1:${(front.server.address() as AddressInfo).port}`;
  stack.host.connector.setOrigin(origin);
  if (opts.on !== false) {
    const on = await setAssistants(phone, { on: true, ...(opts.dailyCreates ? { dailyCreates: opts.dailyCreates } : {}) });
    if (on.view !== 'applied') throw new Error(`assistants on: ${on.view} ${on.reason ?? ''}`);
  }
  return {
    stack,
    mac,
    phone,
    pool,
    front,
    origin,
    mcpUrl: `${origin}/mcp`,
    close: async () => {
      front.close();
      await pool.close();
      await stack.close();
    },
  };
}

export const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

export type Authorization = { clientId: string; verifier: string; cookie: string; code: string; authRequestId: string; page: Response; waitUrl: string };

/** An assistant registers (DCR) and opens `/authorize`, as claude.ai would. */
export async function beginAuth(env: ConnectorEnv, opts: { scope?: string; name?: string } = {}): Promise<Authorization> {
  const reg = await fetch(`${env.origin}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: opts.name ?? 'Test assistant', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
  });
  const { client_id: clientId } = (await reg.json()) as { client_id: string };
  const verifier = randomBytes(32).toString('base64url');
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: s256(verifier), code_challenge_method: 'S256', state: 'st', ...(opts.scope ? { scope: opts.scope } : {}) });
  const page = await fetch(`${env.origin}/authorize?${q}`, { redirect: 'manual' });
  const html = await page.clone().text();
  const cookie = (page.headers.get('set-cookie') ?? '').split(';')[0]!;
  // The code's own element: the wait URL's random request id can contain a code-shaped run too.
  const code = html.match(/letter-spacing:\.1em">([A-Z2-9]{4}-[A-Z2-9]{4})</)?.[1] ?? '';
  const waitUrl = html.match(/url=([^"]+)"/)?.[1]?.replace(/&amp;/g, '&') ?? '';
  const authRequestId = decodeURIComponent(waitUrl.split('request=')[1] ?? '');
  return { clientId, verifier, cookie, code, authRequestId, page, waitUrl };
}

/** The phone's copy of the consent card for this request (it catches up from the journal). */
export async function consentOn(client: CloudClient, authRequestId: string) {
  for (let i = 0; i < 100; i++) {
    await client.catchUp();
    const ask = openConsentAsks(client).find((a) => a.askId === authRequestId);
    if (ask) return ask;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('no consent card');
}

/** Follow the browser's wait page until it redirects; the redirect URL, or null. */
export async function follow(env: ConnectorEnv, a: Authorization, tries = 30): Promise<URL | null> {
  for (let i = 0; i < tries; i++) {
    const w = await fetch(new URL(a.waitUrl, env.origin), { headers: { cookie: a.cookie }, redirect: 'manual' });
    if (w.status === 302) return new URL(w.headers.get('location') ?? '');
    if (w.status !== 200) return null;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

export async function token(env: ConnectorEnv, form: Record<string, string>) {
  const res = await fetch(`${env.origin}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

/** The whole sign-in: register, authorize, approve on `approver` (the phone), exchange. */
export async function signIn(env: ConnectorEnv, opts: { scope?: string; approver?: CloudClient } = {}) {
  const a = await beginAuth(env, opts);
  const ask = await consentOn(opts.approver ?? env.phone, a.authRequestId);
  const answered = await answerConsent(opts.approver ?? env.phone, ask.askId, 'allow', a.code);
  if (!answered.ok) throw new Error(answered.message);
  const back = await follow(env, a);
  const code = back?.searchParams.get('code');
  if (!code) throw new Error('no code');
  const t = await token(env, { grant_type: 'authorization_code', client_id: a.clientId, code, code_verifier: a.verifier, redirect_uri: REDIRECT });
  if (t.status !== 200) throw new Error(`token ${t.status} ${JSON.stringify(t.body)}`);
  const grantId = env.stack.host.connector.auth.listGrants()[0]!.id;
  return { ...a, access: t.body.access_token!, refresh: t.body.refresh_token!, grantId };
}

/** The official MCP SDK client, with the bearer, as an assistant's MCP runtime holds it. */
export async function mcpClient(env: ConnectorEnv, access: string): Promise<Client> {
  const client = new Client({ name: 'assistant', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(env.mcpUrl), { requestInit: { headers: { authorization: `Bearer ${access}` } } }));
  return client;
}

export async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
  return { ...r, text: r.content.map((c) => c.text).join('\n') };
}

/** One raw MCP request with a bearer (the response as is). */
export async function rawMcp(env: ConnectorEnv, access: string, body: Record<string, unknown>) {
  const res = await fetch(env.mcpUrl, { method: 'POST', headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', ...body }) });
  return { status: res.status, headers: res.headers, text: await res.text() };
}
