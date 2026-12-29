/**
 * The machine's half of a run's keys (docs/system/cloud-automations-keys.md).
 * Root makes a key and a machine token in memory when the host asks, reads them
 * once when the run starts, and stands a proxy in front of the vendor hosts:
 * the run reaches `api.supabase.com` and `api.vercel.com` there, holding
 * placeholders, and each request goes on to the cloud host, which holds the
 * keys. A run with no keys gets only what it needs to reach the web.
 */
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PIN_DIR, type SandboxLink } from '../automation/sandbox.js';
import { vendorOfKey } from '../host/automation-rules.js';
import { vendorTls, vendorTrustEnv, writeVendorTrust } from './automation-intercept.js';
import type { SandboxSidecar } from './automation-run.js';
import { rekey } from './rekey.js';
import { startSniProxy } from './sni-proxy.js';
import { VENDOR_HOSTS } from './wire.js';

/** What the proxy needs of the machine. A test stands in. */
export type VendorNet = {
  pinDir: string;
  /** A loopback address of its own, and the port the vendors' clients use. */
  listenHost: string;
  tlsPort: number;
  /** `/etc/hosts`, or null where names are not pointed (tests). */
  hosts: string | null;
  /** The platform's own CA, which every TLS client needs where the platform ends TLS. */
  platformCa: { bundle: string; extra: string };
  /** What the run's filesystem is mounted as, for tests (rekey.ts). */
  mounts?: string;
};

export const realVendorNet = (): VendorNet => ({
  pinDir: PIN_DIR,
  listenHost: '127.10.0.1',
  tlsPort: 443,
  hosts: '/etc/hosts',
  platformCa: { bundle: '/.fly/run/egress/ca-bundle.pem', extra: '/.fly/run/egress/extra-ca.pem' },
});

export type RunPin = { token: string; secretKey: string };

/** `automation-run.js --pin <sprite>`: a new pair in memory, and the one line the host pins. */
export function makePin(sprite: string, net: VendorNet = realVendorNet()): string {
  return rekey({ sprite, bootDir: net.pinDir, chown: false, ...(net.mounts !== undefined ? { mounts: net.mounts } : {}) });
}

/** The pair the host pinned, read once and removed. Before the run's memory folders are made afresh. */
export function takePin(net: VendorNet = realVendorNet()): RunPin | null {
  const key = join(net.pinDir, 'boot.key');
  const token = join(net.pinDir, 'machine-token');
  if (!existsSync(key) || !existsSync(token)) return null;
  const pin = { secretKey: readFileSync(key, 'utf8').trim(), token: readFileSync(token, 'utf8').trim() };
  rmSync(net.pinDir, { recursive: true, force: true });
  return pin;
}

const MARK = '# sideboard automation vendors';

/** Point the vendor names at the proxy; what it returns takes the lines out again. */
function pointVendors(path: string, address: string): () => void {
  const without = () =>
    readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => !line.endsWith(MARK))
      .join('\n');
  const before = without();
  writeFileSync(path, before);
  appendFileSync(path, `${before && !before.endsWith('\n') ? '\n' : ''}${VENDOR_HOSTS.map((host) => `${address} ${host} ${MARK}`).join('\n')}\n`);
  return () => writeFileSync(path, without());
}

/**
 * The sidecar of one run. With a vendor's key it needs the link and the pin, and
 * without either the run does not start: nothing may reach a vendor around the
 * host.
 */
export function vendorSidecar(link: SandboxLink | undefined, pin: RunPin | null, work: string, net: VendorNet = realVendorNet()): SandboxSidecar {
  return async (env, grant) => {
    // Root's and the run's alike: the platform's CA, where there is one.
    const platform = existsSync(net.platformCa.bundle) ? net.platformCa : null;
    if (!grant.keyNames.some((name) => vendorOfKey(name))) {
      return { env: platform ? { ...env, SSL_CERT_FILE: platform.bundle, NODE_EXTRA_CA_CERTS: platform.extra } : env, close: () => {} };
    }
    if (!link || !pin) throw new Error('the run has keys and no link to the cloud host for them');
    const tls = vendorTls();
    // In the run's own memory folder: neither is secret, and both end with the run.
    const files = { bundle: join(work, 'vendor-ca-bundle.pem'), extra: join(work, 'vendor-extra-ca.pem') };
    writeVendorTrust(files, tls.ca, platform ?? {});
    const proxy = await startSniProxy({
      listenHost: net.listenHost,
      tlsPort: net.tlsPort,
      httpPort: 0,
      // Only the vendor hosts go anywhere from here; every other name is refused.
      resolve: async () => [],
      router: { host: link.host, port: link.port, pin: link.pin, clientSecretKey: pin.secretKey },
      machineToken: pin.token,
      vendor: tls,
    });
    let restore = () => {};
    try {
      if (net.hosts) restore = pointVendors(net.hosts, net.listenHost);
    } catch (err) {
      await proxy.close();
      throw err;
    }
    return {
      env: { ...env, ...vendorTrustEnv(files) },
      close: async () => {
        restore();
        await proxy.close();
      },
    };
  };
}
