import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { connect } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Test helpers shared by the edge and edge-connector tests. */

export const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** A self-signed P-256 certificate for `host` (what ACME would issue the Mac). `org` labels it. */
export function selfSignedCert(host: string, opts: { org?: string; days?: number } = {}): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sb-edge-cert-'));
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', String(opts.days ?? 2),
    '-subj', `/CN=${host}${opts.org ? `/O=${opts.org}` : ''}`, '-addext', `subjectAltName=DNS:${host}`,
    '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
  ], { stdio: 'ignore' });
  return { key: readFileSync(join(dir, 'key.pem'), 'utf8'), cert: readFileSync(join(dir, 'cert.pem'), 'utf8') };
}

export async function until(pred: () => boolean | Promise<boolean>, ms = 5000, what = 'condition'): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The first bytes a TLS client sends for `servername`. */
export async function clientHello(servername: string): Promise<Buffer> {
  return new Promise((resolve) => {
    const server = createServer((sock) => {
      sock.once('data', (data) => {
        resolve(data);
        sock.destroy();
        server.close();
      });
    }).listen(0, '127.0.0.1', () => {
      const c = connect({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, servername, rejectUnauthorized: false });
      c.on('error', () => {});
    });
  });
}

