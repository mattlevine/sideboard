import { isScrubName } from '../../mirror/env-scrub.js';
import { foldName, safeRel, unsafeTreePath } from '../../mirror/safe-write.js';
import { carriesFlyToken, carriesGithubToken, envEntries, isWithheldFromCloud, maskTokens, type EnvEntry } from '../github/credentials.js';
import type { LeftOut, LeftOutWhy } from './wire.js';

/**
 * What of one env file may go to the cloud (docs/system/self-hosted-cloud.md
 * §25.5, §25.9): no GitHub, Fly or Sprites token, no VPN config or VPN
 * credential, no private key. The Mac filters with this before sending; the
 * host runs it again on what arrives, and refuses a file it would change.
 *
 * Files are read as latin1, so every byte that stays is the byte that was there.
 */

export type Dropped = { key: string; text: string };

export type Filtered = {
  /** What may be sent, or null when none of the file may. */
  content: Buffer | null;
  left: LeftOut[];
  /** The lines left out of a file that did go, as they were: the Mac keeps them when a changed copy comes back. */
  dropped: Dropped[];
};

/** A path that must never be read, sent or written as an env file. */
export function envPathProblem(path: string): LeftOutWhy | null {
  if (!safeRel(path) || unsafeTreePath(path) || path.includes('\\') || /[\n\r]/.test(path)) return 'outside';
  return foldName(path.split('/').pop()!) === 'settings.local.toml' ? 'settings-local' : null;
}

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const PUTTY = /PuTTY-User-Key-File-\d/;
const WIREGUARD_KEY = /^\s*(?:PrivateKey|PresharedKey)\s*=\s*[A-Za-z0-9+/]{43}=/im;
const TAILSCALE_KEY = /\btskey-[A-Za-z0-9-]{10,}/;
const KEY_FILE = /\.(p12|pfx|jks|keystore|ppk)$/;
const VPN_PARTS = new Set(['VPN', 'OPENVPN', 'OVPN', 'WG', 'WIREGUARD', 'TAILSCALE']);

/** `-----BEGIN … PRIVATE KEY-----` written in base64, as CI variables often hold it. */
function encodedPem(value: string): boolean {
  for (const run of value.match(/LS0tLS1CRUdJTi[A-Za-z0-9+/]{20,}/g) ?? []) {
    if (PEM_BEGIN.test(Buffer.from(run.slice(0, 200), 'base64').toString('latin1'))) return true;
  }
  return false;
}

export const holdsPrivateKey = (text: string): boolean => PEM_BEGIN.test(text) || PUTTY.test(text) || encodedPem(text);

function isVpnConfig(name: string, text: string): boolean {
  if (name.endsWith('.ovpn')) return true;
  // WireGuard: an interface section with its key.
  if (/^\s*\[Interface\]/im.test(text) && /^\s*PrivateKey\s*=/im.test(text)) return true;
  // OpenVPN: a remote, and either `client` or a tunnel device, or inline key blocks.
  if (/^\s*remote\s+\S+/m.test(text) && /^\s*(client\s*$|dev\s+(tun|tap))/m.test(text)) return true;
  return /^<(tls-auth|tls-crypt|tls-crypt-v2)>/m.test(text);
}

const vpnName = (name: string): boolean => {
  const upper = name.toUpperCase();
  return upper === 'TS_AUTHKEY' || upper.split(/[_.-]/).some((part) => VPN_PARTS.has(part));
};

function entryReason(entry: EnvEntry, text: string): LeftOutWhy | null {
  if (holdsPrivateKey(text)) return 'private-key';
  if (WIREGUARD_KEY.test(text) || TAILSCALE_KEY.test(text) || (entry.name !== null && vpnName(entry.name))) return 'vpn';
  const token = entry.name !== null ? isWithheldFromCloud(entry.name, entry.value) : carriesGithubToken(entry.bare) || carriesFlyToken(entry.bare);
  return token ? 'token' : null;
}

/** The line ranges of private keys pasted over several lines; null when one has no end. */
function pemBlocks(lines: string[]): [number, number][] | null {
  const out: [number, number][] = [];
  for (let i = 0; i < lines.length; i++) {
    const begin = PEM_BEGIN.exec(lines[i]!);
    if (!begin) continue;
    let j = i;
    let rest = lines[i]!.slice(begin.index + begin[0].length);
    while (!PEM_END.test(rest)) {
      if (++j >= lines.length) return null;
      rest = lines[j]!;
    }
    out.push([i, j]);
    i = j;
  }
  return out;
}

const whole = (file: string, why: LeftOutWhy): Filtered => ({ content: null, left: [{ file, why }], dropped: [] });

export function filterEnvFile(path: string, bytes: Buffer): Filtered {
  const problem = envPathProblem(path);
  if (problem) return whole(path, problem);
  // A token in the name itself would travel with the file.
  if (carriesGithubToken(path) || carriesFlyToken(path)) return whole(maskTokens(path), 'token');
  const name = foldName(path.split('/').pop()!);
  const raw = bytes.toString('latin1');
  // UTF-16 puts a NUL between the letters: the shapes are looked for without them.
  const probe = raw.replace(/\0/g, '');
  if (KEY_FILE.test(name)) return whole(path, 'private-key');
  if (isVpnConfig(name, probe)) return whole(path, 'vpn');
  const binary = raw.includes('\0');
  // Lines can be left out of an env file. Anything else with a key in it (a .pem, a JSON key file) stays whole on the Mac.
  if (binary || !isScrubName(path)) {
    if (holdsPrivateKey(probe)) return whole(path, 'private-key');
    if (TAILSCALE_KEY.test(probe) || WIREGUARD_KEY.test(probe)) return whole(path, 'vpn');
    if (binary) {
      return carriesGithubToken(probe) || carriesFlyToken(probe) ? whole(path, 'token') : { content: bytes, left: [], dropped: [] };
    }
  }
  const lines = raw.split('\n');
  const blocks = pemBlocks(lines);
  if (!blocks) return whole(path, 'private-key');
  const left: LeftOut[] = [];
  const dropped: Dropped[] = [];
  const kept: string[] = [];
  let skipTo = -1;
  for (const entry of envEntries(lines)) {
    if (entry.end <= skipTo) continue;
    const start = Math.max(entry.start, skipTo + 1);
    let end = entry.end;
    const block = blocks.find(([a, b]) => a <= end && b >= start);
    if (block) end = Math.max(end, block[1]);
    const text = lines.slice(start, end + 1).join('\n');
    const why = block ? 'private-key' : entryReason(entry, text.replace(/\r/g, ''));
    if (!why) {
      kept.push(...lines.slice(start, end + 1));
      continue;
    }
    // The name is shown to the person: a token used as a name is starred out.
    const key = maskTokens(entry.name ?? `line ${entry.start + 1}`);
    left.push({ file: path, key, why });
    dropped.push({ key, text });
    skipTo = end;
  }
  const content = kept.join('\n');
  // What a token or key slipped past the entries (a name that is one, say) takes the whole file.
  if (carriesGithubToken(content) || carriesFlyToken(content)) return whole(path, 'token');
  if (holdsPrivateKey(content)) return whole(path, 'private-key');
  return { content: left.length ? Buffer.from(content, 'latin1') : bytes, left, dropped };
}
