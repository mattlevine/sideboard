import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConnectorHost } from './connector-host.js';
import { EdgeSessionRefused } from './edge-session.js';
import type { ConnectorHostStatus, EdgeSessionView } from './connector-ipc.js';
import type { ConnectorState, ConnectorStateStore } from './connector-auth.js';

/** A stand-in for run-http.js that speaks the IPC protocol and records what it was told. */
const FAKE_CHILD = `
const port = process.argv[process.argv.indexOf('--port') + 1];
if (port === '1') { process.send({ type: 'error', message: 'Port 1 is in use. Pick another port.' }); setTimeout(() => process.exit(1), 50); }
else {
  const grant = { id: 'g1', clientName: 'Claude', verified: true, redirectHost: 'claude.ai', scopes: ['sideboard:read'], createdAt: 1 };
  process.send({ type: 'listening', mcpUrl: 'http://127.0.0.1:' + port + '/mcp', grants: [] });
  process.send({ type: 'pending', pending: { code: 'ABCD-EFGH', clientName: 'Claude', verified: true, redirectHost: 'claude.ai', scopes: ['sideboard:read'], createdAt: 1 } });
  process.on('message', (m) => {
    if (m.type === 'approve') { process.send({ type: 'pending_resolved', code: m.code }); process.send({ type: 'grants', grants: [grant] }); }
    if (m.type === 'revoke') process.send({ type: 'grants', grants: [] });
    if (m.type === 'deny' && m.code === 'crash') process.exit(3);
    if (m.type === 'edge' && m.session) process.send({ type: 'edge-state', state: 'connected', url: m.session.mcpUrl });
    if (m.type === 'edge' && !m.session) process.stderr.write('tunnel closed\\n');
  });
  process.on('disconnect', () => process.exit(0));
}
`;

function fakeEntry(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sb-connector-host-'));
  const file = join(dir, 'run-http.mjs');
  writeFileSync(file, FAKE_CHILD);
  return file;
}

function memoryStore(initial: ConnectorState | null = null): ConnectorStateStore & { state: ConnectorState | null } {
  return {
    state: initial,
    load() {
      return this.state;
    },
    save(next) {
      this.state = next;
    },
  };
}

async function until(host: ConnectorHost, pred: (s: ConnectorHostStatus) => boolean): Promise<ConnectorHostStatus> {
  for (let i = 0; i < 100; i += 1) {
    if (pred(host.getStatus())) return host.getStatus();
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out: ${JSON.stringify(host.getStatus())}`);
}

let host: ConnectorHost | null = null;
afterEach(() => {
  host?.stop();
  host = null;
});

describe('ConnectorHost', () => {
  it('starts the child, relays a pending request, and approves it over IPC', async () => {
    const entry = fakeEntry();
    host = new ConnectorHost({ entry: () => entry, store: memoryStore() });
    host.sync({ enabled: true, port: 8790 });
    const listening = await until(host, (s) => s.state === 'listening' && s.pending.length === 1);
    expect(listening.mcpUrl).toBe('http://127.0.0.1:8790/mcp');
    host.approve('ABCD-EFGH');
    const done = await until(host, (s) => s.pending.length === 0 && s.grants.length === 1);
    expect(done.grants[0]?.clientName).toBe('Claude');
    host.revoke('g1');
    await until(host, (s) => s.grants.length === 0);
  });

  it('turns off with the setting and shows saved grants while off', async () => {
    const store = memoryStore({
      v: 1,
      clients: [],
      grants: [{ id: 'g1', clientId: 'c', clientName: 'ChatGPT', verified: false, redirectHost: 'chatgpt.com', scopes: ['sideboard:read'], resource: 'r', createdAt: 1 }],
      tokens: [{ hash: 'h', grantId: 'g1', scopes: ['sideboard:read'], expiresAt: Date.now() + 1000, kind: 'access' }],
    });
    const entry = fakeEntry();
    host = new ConnectorHost({ entry: () => entry, store });
    expect(host.getStatus()).toMatchObject({ state: 'off', grants: [{ clientName: 'ChatGPT' }] });
    // Revoke while off edits the saved file, tokens included.
    host.revoke('g1');
    expect(store.state?.grants).toEqual([]);
    expect(store.state?.tokens).toEqual([]);
    expect(host.getStatus().grants).toEqual([]);
  });

  it('reports a port in use and does not restart into the same failure', async () => {
    const entry = fakeEntry();
    host = new ConnectorHost({ entry: () => entry, store: memoryStore() });
    host.sync({ enabled: true, port: 1 });
    const failed = await until(host, (s) => s.state === 'error');
    expect(failed.error).toContain('in use');
    await new Promise((r) => setTimeout(r, 300));
    expect(host.getStatus().state).toBe('error');
  });

  it('restarts a child that died unexpectedly', async () => {
    const entry = fakeEntry();
    host = new ConnectorHost({ entry: () => entry, store: memoryStore() });
    host.sync({ enabled: true, port: 8790 });
    await until(host, (s) => s.state === 'listening');
    host.deny('crash');
    await until(host, (s) => s.state === 'starting');
    await until(host, (s) => s.state === 'listening');
  }, 15_000);

  it('hands the relay session to the child for the public address, refreshes it, and turns it off', async () => {
    const entry = fakeEntry();
    let calls = 0;
    const session = (): Promise<EdgeSessionView> => {
      calls += 1;
      return Promise.resolve({
        host: 'm-abcdefghjkmn.mcp.example.test',
        mcpUrl: 'https://m-abcdefghjkmn.mcp.example.test/mcp',
        tunnelUrl: 'wss://edge.example.test/tunnel',
        acmeDirectory: 'https://acme.example.test/dir',
        credential: `c${calls}`,
        dnsCredential: `d${calls}`,
        // Expires almost at once, so the host asks again right away (10s floor in production).
        expiresAt: Date.now(),
        relayOrigin: 'https://relay.example.test',
      });
    };
    host = new ConnectorHost({ entry: () => entry, store: memoryStore(), edgeSession: session });
    host.sync({ enabled: true, port: 8790, edge: true });
    const on = await until(host, (s) => s.edge.state === 'connected');
    expect(on.edge.url).toBe('https://m-abcdefghjkmn.mcp.example.test/mcp');
    host.sync({ enabled: true, port: 8790, edge: false });
    expect(host.getStatus().edge).toEqual({ state: 'off', url: null, error: null });
    expect(host.getStatus().state).toBe('listening');
  });

  const edgeSession = (credential: string): EdgeSessionView => ({
    host: 'm-abcdefghjkmn.mac.example.test',
    mcpUrl: 'https://m-abcdefghjkmn.mac.example.test/mcp',
    tunnelUrl: 'wss://edge.example.test/tunnel',
    acmeDirectory: 'https://acme.example.test/dir',
    credential,
    dnsCredential: `dns-${credential}`,
    expiresAt: Date.now(),
    relayOrigin: 'https://relay.example.test',
  });

  it('closes the public tunnel at once on sign-out or a relay switch, before asking the relay again', async () => {
    const entry = fakeEntry();
    const lines: string[] = [];
    let signedIn = true;
    host = new ConnectorHost({
      entry: () => entry,
      store: memoryStore(),
      edgeSession: () => (signedIn ? Promise.resolve(edgeSession('c1')) : Promise.reject(new EdgeSessionRefused('Sign in under Settings → Remote → Phone sign-in first.', true))),
      log: (line) => lines.push(line),
    });
    host.sync({ enabled: true, port: 8790, edge: true, edgeAccount: 'relay-a|account-1' });
    await until(host, (s) => s.edge.state === 'connected');
    signedIn = false;
    host.sync({ enabled: true, port: 8790, edge: true, edgeAccount: 'relay-a|' });
    const out = await until(host, (s) => s.edge.state === 'error' && lines.includes('tunnel closed'));
    expect(out.edge.error).toContain('Phone sign-in');
    expect(out.state).toBe('listening');
  });

  it('closes the public tunnel when the relay refuses to renew its credential', async () => {
    const entry = fakeEntry();
    const lines: string[] = [];
    let calls = 0;
    host = new ConnectorHost({
      entry: () => entry,
      store: memoryStore(),
      edgeSession: () => (++calls === 1 ? Promise.resolve({ ...edgeSession('c1'), expiresAt: Date.now() + 60_000 }) : Promise.reject(new EdgeSessionRefused('This Mac was removed from your account.'))),
      edgeRefreshMinMs: 50,
      log: (line) => lines.push(line),
    });
    host.sync({ enabled: true, port: 8790, edge: true, edgeAccount: 'a' });
    const out = await until(host, (s) => s.edge.state === 'error' && lines.includes('tunnel closed'));
    expect(out.edge.error).toContain('removed');
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('keeps serving through a relay outage until the credential runs out, then closes', async () => {
    const entry = fakeEntry();
    const lines: string[] = [];
    let calls = 0;
    host = new ConnectorHost({
      entry: () => entry,
      store: memoryStore(),
      edgeSession: () => (++calls === 1 ? Promise.resolve({ ...edgeSession('c1'), expiresAt: Date.now() + 600 }) : Promise.reject(new Error('The relay answered HTTP 503.'))),
      edgeRefreshMinMs: 50,
      log: (line) => lines.push(line),
    });
    host.sync({ enabled: true, port: 8790, edge: true, edgeAccount: 'a' });
    await until(host, (s) => s.edge.state === 'error');
    expect(lines).not.toContain('tunnel closed');
    await until(host, () => lines.includes('tunnel closed'));
  });

  it('shows why the public address is not available and keeps the loopback server up', async () => {
    const entry = fakeEntry();
    host = new ConnectorHost({
      entry: () => entry,
      store: memoryStore(),
      edgeSession: () => Promise.reject(new Error('Sign in under Settings → Remote → Phone sign-in first.')),
    });
    host.sync({ enabled: true, port: 8790, edge: true });
    const failed = await until(host, (s) => s.edge.state === 'error');
    expect(failed.edge.error).toContain('Phone sign-in');
    expect(failed.state).toBe('listening');
  });

  it('says so when the install has no HTTP entry', () => {
    host = new ConnectorHost({ entry: () => null, store: memoryStore() });
    host.sync({ enabled: true, port: 8790 });
    return until(host, (s) => s.state === 'error').then((s) => expect(s.error).toContain('run-http.js'));
  });
});
