import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GITHUB_DOMAINS } from './wire.js';

/**
 * The certificates the egress proxy shows for GitHub's hosts
 * (docs/system/self-hosted-cloud.md §2.5, S4). The CA is made at each start in
 * uid `egress`, which alone holds its keys; only its certificate is written
 * out, for the agent's tools to trust. It is name-constrained to GitHub's
 * domains, and is trusted only inside this machine.
 */

export type ProxyTls = { ca: string; key: string; issue(host: string): string };
export type GithubTls = ProxyTls;

function derLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

const seq = (...c: Buffer[]) => tlv(0x30, ...c);
const oid = (hex: string) => tlv(0x06, Buffer.from(hex, 'hex'));
const octets = (b: Buffer) => tlv(0x04, b);
const bits = (b: Buffer, unused = 0) => tlv(0x03, Buffer.from([unused]), b);
const TRUE = tlv(0x01, Buffer.from([0xff]));
const ECDSA_SHA256 = seq(oid('2a8648ce3d040302'));
const extension = (id: string, value: Buffer, critical = false) => seq(oid(id), ...(critical ? [TRUE] : []), octets(value));
const name = (cn: string) => seq(tlv(0x31, seq(oid('550403'), tlv(0x0c, Buffer.from(cn)))));
/** RFC 5280 §4.1.2.5: UTCTime (two-digit year) up to 2049, GeneralizedTime from 2050. LibreSSL refuses the other way round. */
function time(at: number): Buffer {
  const digits = new Date(at).toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const utc = Number(digits.slice(0, 4)) < 2050;
  return tlv(utc ? 0x17 : 0x18, Buffer.from(`${utc ? digits.slice(2) : digits}Z`));
}
const dnsName = (host: string) => tlv(0x82, Buffer.from(host));
const pem = (der: Buffer) => `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  // The key identifier: a hash of the public point, the last 65 bytes of the SPKI.
  return { privateKey, spki, id: createHash('sha1').update(spki.subarray(spki.length - 65)).digest() };
}

function certificate(input: { subject: Buffer; issuer: Buffer; spki: Buffer; signer: KeyObject; extensions: Buffer[]; now: number }): string {
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x40;
  const validity = seq(time(input.now - 24 * 3600_000), time(input.now + 5 * 365 * 24 * 3600_000));
  const tbs = seq(tlv(0xa0, tlv(0x02, Buffer.from([2]))), tlv(0x02, serial), ECDSA_SHA256, input.issuer, validity, input.subject, input.spki, tlv(0xa3, seq(...input.extensions)));
  return pem(seq(tbs, ECDSA_SHA256, bits(sign('sha256', tbs, input.signer))));
}

export function githubTls(now: number = Date.now()): GithubTls {
  return constrainedTls('Sideboard GitHub proxy (this machine only)', GITHUB_DOMAINS, now);
}

/** A new CA that can vouch for `domains` and nothing else, and the certificates made from it. */
export function constrainedTls(commonName: string, domains: readonly string[], now: number = Date.now()): ProxyTls {
  const ca = keyPair();
  const leaf = keyPair();
  const caName = name(commonName);
  const skid = (id: Buffer) => extension('551d0e', octets(id));
  const akid = extension('551d23', seq(tlv(0x80, ca.id)));
  const caCert = certificate({
    subject: caName,
    issuer: caName,
    spki: ca.spki,
    signer: ca.privateKey,
    now,
    extensions: [
      extension('551d13', seq(TRUE, tlv(0x02, Buffer.from([0]))), true), // CA, no intermediates
      extension('551d0f', bits(Buffer.from([0x06]), 1), true), // keyCertSign, cRLSign
      extension('551d1e', seq(tlv(0xa0, ...domains.map((d) => seq(dnsName(d))))), true), // name constraints: these domains and below
      skid(ca.id),
      akid,
    ],
  });
  const key = leaf.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
  const issued = new Map<string, string>();
  return {
    ca: caCert,
    key,
    /** A certificate for one name, made the first time a client asks for it. */
    issue(host: string): string {
      let cert = issued.get(host);
      if (!cert) {
        // A wildcard allowlist entry lets an agent make up names without end.
        if (issued.size >= 200) issued.clear();
        cert = certificate({
          // A common name holds 64 characters; the name clients check is the alternative name below.
          subject: name(host.slice(0, 64)),
          issuer: caName,
          spki: leaf.spki,
          signer: ca.privateKey,
          now,
          extensions: [
            extension('551d13', seq(), true),
            extension('551d0f', bits(Buffer.from([0x80]), 7), true), // digitalSignature
            extension('551d25', seq(oid('2b06010505070301'))), // serverAuth
            extension('551d11', seq(dnsName(host))),
            skid(leaf.id),
            akid,
          ],
        });
        issued.set(host, cert);
      }
      return cert;
    },
  };
}

export const SYSTEM_CA_BUNDLE = '/etc/ssl/certs/ca-certificates.crt';

/** The files under the proxy's directory: what the agent's tools are pointed at. */
export const caFiles = (dir: string) => ({ bundle: join(dir, 'ca-bundle.pem'), extra: join(dir, 'extra-ca.pem'), gitconfig: join(dir, 'gitconfig') });

const HELPER = '!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=${GH_TOKEN:-$GITHUB_TOKEN}"; }; f';
const quoted = (v: string) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * Write what a harness needs to use the proxy: a CA bundle (the machine's
 * roots, plus ours), the extra roots alone for Node, and a git system config
 * whose credential helper prints the launch's `$GH_TOKEN` placeholder. None of
 * it is secret.
 */
export function writeGithubTrust(dir: string, ca: string, opts: { bundle?: string; extra?: string; systemConfig?: string } = {}): void {
  const read = (path: string | undefined) => (path && existsSync(path) ? `${readFileSync(path, 'utf8').trim()}\n` : '');
  const files = caFiles(dir);
  mkdirSync(dir, { recursive: true });
  const put = (path: string, text: string) => {
    writeFileSync(`${path}.tmp`, text, { mode: 0o644 });
    chmodSync(`${path}.tmp`, 0o644);
    renameSync(`${path}.tmp`, path);
  };
  put(files.bundle, `${read(opts.bundle ?? SYSTEM_CA_BUNDLE)}${ca}`);
  put(files.extra, `${read(opts.extra)}${ca}`);
  put(
    files.gitconfig,
    [
      '[include]',
      `\tpath = ${quoted(opts.systemConfig ?? '/etc/gitconfig')}`,
      '[credential "https://github.com"]',
      '\thelper =',
      `\thelper = ${quoted(HELPER)}`,
      '[http "https://github.com/"]',
      `\tsslCAInfo = ${quoted(files.bundle)}`,
      // There is no SSH key on this machine; an SSH remote goes the same way as an HTTPS one.
      '[url "https://github.com/"]',
      '\tinsteadOf = git@github.com:',
      '\tinsteadOf = ssh://git@github.com/',
      '',
    ].join('\n'),
  );
}

/** For a harness or a clone: trust the proxy. Empty where no proxy wrote its files. */
export function githubTrustEnv(dir: string): Record<string, string> {
  const files = caFiles(dir);
  if (!existsSync(files.bundle) || !existsSync(files.gitconfig)) return {};
  return {
    GIT_CONFIG_SYSTEM: files.gitconfig,
    GIT_SSL_CAINFO: files.bundle,
    SSL_CERT_FILE: files.bundle,
    CURL_CA_BUNDLE: files.bundle,
    REQUESTS_CA_BUNDLE: files.bundle,
    NODE_EXTRA_CA_CERTS: files.extra,
    DENO_CERT: files.extra,
  };
}

/** {@link githubTrustEnv}, waited for briefly: at boot the proxy may still be writing its files. */
export async function waitForGithubTrust(dir: string | undefined, say: (line: string) => void): Promise<Record<string, string>> {
  if (!dir) return {};
  for (let i = 0; i < 100; i++) {
    const env = githubTrustEnv(dir);
    if (env.GIT_CONFIG_SYSTEM) return env;
    await new Promise((r) => setTimeout(r, 100));
  }
  say('the egress proxy wrote no CA bundle; GitHub will not be reachable');
  return {};
}
