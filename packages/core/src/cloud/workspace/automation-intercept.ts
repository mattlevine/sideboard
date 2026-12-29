import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { constrainedTls, SYSTEM_CA_BUNDLE, type ProxyTls } from './github-ca.js';
import { carryIntercept, type Intercept, type InterceptOptions } from './github-intercept.js';
import { isVendorHost, VENDOR_HOSTS } from './wire.js';

/**
 * The sandbox side of an automation's keys (docs/system/cloud-automations-keys.md):
 * on an automation machine the egress proxy ends TLS for the vendor hosts, with
 * a CA that can vouch for those names only, and carries each request to the
 * cloud host. The machine holds placeholders; the host holds the keys.
 */

export function vendorTls(now: number = Date.now()): ProxyTls {
  return constrainedTls('Sideboard vendor proxy (this machine only)', VENDOR_HOSTS, now);
}

export function automationIntercept(opts: InterceptOptions): Intercept {
  return carryIntercept(opts, { matches: isVendorHost, fallback: VENDOR_HOSTS[0], refused: 'not a vendor host' });
}

export type VendorTrustFiles = { bundle: string; extra: string };

/**
 * Write the two files a run trusts the proxy through: the machine's roots plus
 * ours (for `SSL_CERT_FILE`), and the extra roots alone (for Node). `platform`
 * names a CA the platform itself needs, kept in both. Neither is secret.
 */
export function writeVendorTrust(files: VendorTrustFiles, ca: string, platform: { bundle?: string; extra?: string } = {}): void {
  const read = (path: string | undefined) => (path && existsSync(path) ? `${readFileSync(path, 'utf8').trim()}\n` : '');
  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, text, { mode: 0o644 });
    chmodSync(`${path}.tmp`, 0o644);
    renameSync(`${path}.tmp`, path);
  };
  put(files.bundle, `${read(platform.bundle ?? SYSTEM_CA_BUNDLE)}${ca}`);
  put(files.extra, `${read(platform.extra)}${ca}`);
}

/** The environment that makes Python, curl and Node accept the proxy. */
export function vendorTrustEnv(files: VendorTrustFiles): Record<string, string> {
  return {
    SSL_CERT_FILE: files.bundle,
    REQUESTS_CA_BUNDLE: files.bundle,
    CURL_CA_BUNDLE: files.bundle,
    NODE_EXTRA_CA_CERTS: files.extra,
  };
}
