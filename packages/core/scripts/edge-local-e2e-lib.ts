/**
 * Helpers for scripts/edge-local-e2e.ts: the assistant-side OAuth provider,
 * the consent dance on this Mac, raw TLS probes through the edge, the MCP
 * Inspector CLI, and the "edge sees only TLS" capture.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connect } from 'node:tls';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';

export async function until<T>(get: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms: number, what: string, everyMs = 100): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** The official MCP SDK client's OAuth provider, as an assistant would implement it. */
export class Provider implements OAuthClientProvider {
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

/**
 * What a person does in the browser: open the sign-in page, read its code,
 * approve the matching card on the Mac (`approve`), and follow the page to the
 * assistant's redirect. Returns that redirect URL (with `code` and `iss`).
 */
export async function consent(authUrl: string, mcpUrl: string, approve: (code: string) => Promise<void>): Promise<URL> {
  const page = await fetch(authUrl, { redirect: 'manual' });
  const cookie = (page.headers.get('set-cookie') ?? '').split(';')[0]!;
  const code = (await page.text()).match(/[A-Z2-9]{4}-[A-Z2-9]{4}/)?.[0];
  if (!code) throw new Error(`no sign-in code on the page (HTTP ${page.status})`);
  await approve(code);
  for (let i = 0; i < 50; i += 1) {
    const w = await fetch(new URL(`/authorize/wait?code=${code}`, mcpUrl), { headers: { cookie }, redirect: 'manual' });
    if (w.status === 302) return new URL(w.headers.get('location') ?? '');
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('the sign-in page never redirected');
}

/** `result`: what the CLI wrote to `--output` (the JSON result), `console`: its terminal output. */
export type InspectorRun = { status: number | null; result: string; console: string };

let runs = 0;

/**
 * The MCP Inspector CLI (v2) against `mcpUrl`, with its own OAuth: it prints
 * the authorization URL and waits on its loopback callback. `onAuthUrl` plays
 * the person. Interactive OAuth needs a terminal, so it runs in a
 * pseudo-terminal (Python `pty`) with browser auto-open off. Secrets go to a file under
 * `storageDir`, never a keychain.
 */
export function inspector(mcpUrl: string, storageDir: string, args: string[], onAuthUrl?: (url: string) => void): Promise<InspectorRun> {
  const output = join(storageDir, `result-${(runs += 1)}.json`);
  return new Promise((resolve) => {
    // Node 24 from npm: the Inspector's engines are ^22.23 || ^24.22 || >=26.12, and other versions crash in its OAuth path.
    const cli = ['npx', '-y', '-p', 'node@24', '-p', '@modelcontextprotocol/inspector@2.19.0', '--', 'mcp-inspector', '--cli', mcpUrl, '--transport', 'http', '--output', output, ...args];
    // Python's pty.spawn gives the CLI a terminal without needing one here (macOS `script` does).
    const pty = 'import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))';
    const child = spawn('python3', ['-c', pty, ...cli], {
      cwd: storageDir,
      env: { ...process.env, MCP_INSPECTOR_SECRET_STORE: 'file', MCP_STORAGE_DIR: storageDir, MCP_AUTO_OPEN_ENABLED: 'false', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let console = '';
    let sent = false;
    const onData = (d: Buffer) => {
      console += d;
      const url = console.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').match(/Please navigate to:\s*(https:\/\/\S+)/)?.[1];
      if (url && !sent && onAuthUrl) {
        sent = true;
        onAuthUrl(url);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => child.kill('SIGTERM'), 120_000);
    child.on('close', (status) => {
      clearTimeout(timer);
      let result = '';
      try {
        result = readFileSync(output, 'utf8');
      } catch {
        // no result: the run failed; `console` says why
      }
      resolve({ status, result, console });
    });
  });
}

export async function timed(fn: () => Promise<string>): Promise<{ outcome: string; ms: number }> {
  const started = Date.now();
  const outcome = await fn();
  return { outcome: outcome.split('\n')[0]!.replace(/^.*SSL routines:/, '').slice(0, 100), ms: Date.now() - started };
}

/** The certificate served for `servername` through the edge. */
export function servedCert(port: number, servername: string): Promise<{ issuer: string; san: string; serial: string; validFrom: string; validTo: string }> {
  return new Promise((resolve, reject) => {
    const s = connect({ host: '::1', port, servername }, () => {
      const c = s.getPeerCertificate();
      resolve({ issuer: String(c.issuer?.CN ?? ''), san: String(c.subjectaltname ?? ''), serial: c.serialNumber, validFrom: c.valid_from, validTo: c.valid_to });
      s.end();
    });
    s.on('error', reject);
  });
}

/** A TLS connection opened now; `request()` later sends one HTTP request and reports how it ended and when. */
export async function openTls(port: number, servername: string): Promise<{ request(): Promise<{ outcome: string; ms: number }> }> {
  const s = connect({ host: '::1', port, servername });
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
            s.write(`GET /.well-known/oauth-protected-resource/mcp HTTP/1.0\r\nHost: ${servername}:${port}\r\n\r\n`);
          }),
      ),
  };
}

/** Fresh TLS connection to the edge: 'connected' or the error / close it got. */
export function rawTls(port: number, servername: string): Promise<string> {
  return new Promise((resolve) => {
    const s = connect({ host: '::1', port, servername });
    s.once('secureConnect', () => {
      resolve('connected');
      s.destroy();
    });
    s.once('error', (err) => resolve(err.message));
    s.once('close', () => resolve('closed before TLS finished'));
  });
}

/**
 * Everything the edge forwarded, by stream and direction, held in memory (a disk write per chunk
 * would slow the edge's forwarding path and skew the timing checks). `save` writes it out as
 * [dir][u32 stream][u32 length][bytes]… for a look after the run.
 */
export class FrameCapture {
  readonly flows = new Map<string, Buffer[]>();
  add(dir: 'in' | 'out', stream: number, chunk: Buffer): void {
    const key = `${stream}${dir === 'in' ? 'I' : 'O'}`;
    const parts = this.flows.get(key);
    if (parts) parts.push(Buffer.from(chunk));
    else this.flows.set(key, [Buffer.from(chunk)]);
  }
  save(file: string): void {
    const out: Buffer[] = [];
    for (const [key, parts] of this.flows) {
      for (const chunk of parts) {
        const head = Buffer.alloc(9);
        head.write(key.slice(-1), 0);
        head.writeUInt32BE(Number(key.slice(0, -1)), 1);
        head.writeUInt32BE(chunk.length, 5);
        out.push(head, chunk);
      }
    }
    writeFileSync(file, Buffer.concat(out));
  }
}

/** Walk each stream and direction as TLS records. Anything else is a failure. */
export function analyzeCapture(capture: FrameCapture, markers: string[]) {
  const flows = capture.flows;
  const NAMES: Record<number, string> = { 20: 'change_cipher_spec', 21: 'alert', 22: 'handshake', 23: 'application_data' };
  const records: Record<string, number> = {};
  const problems: string[] = [];
  const cut: string[] = [];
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
    // A flow may end mid-record only if the connection was cut (or is still open); reported, not a failure.
    if (p !== buf.length && !problems.some((x) => x.startsWith(key))) cut.push(`${key}: ${buf.length - p} trailing bytes`);
  }
  const all = Buffer.concat([...flows.values()].flat());
  return {
    flows: flows.size,
    bytes,
    tlsRecords: records,
    notTls: problems,
    cutMidRecord: cut,
    plaintextHits: markers.filter((m) => all.includes(Buffer.from(m))),
    sha256: createHash('sha256').update(all).digest('hex').slice(0, 16),
  };
}
