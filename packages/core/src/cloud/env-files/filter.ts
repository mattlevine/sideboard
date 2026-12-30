import { isScrubName } from '../../mirror/env-scrub.js';
import { foldName, safeRel, unsafeTreePath } from '../../mirror/safe-write.js';
import { holdsPrivateKey, joinLines, PEM_BEGIN, PEM_END, splitLines, TAILSCALE_KEY, vpnName, WIREGUARD_KEY } from './shapes.js';
import { assignments, carriesFlyToken, carriesGithubToken, envEntries, isWithheldFromCloud, maskSecrets, maskTokens, type EnvEntry } from '../github/credentials.js';
import type { LeftOut, LeftOutWhy } from './wire.js';

/**
 * What of one env file may go to the cloud (docs/system/self-hosted-cloud.md
 * §25.5, §25.9): no GitHub, Fly or Sprites token, no VPN config or VPN
 * credential, no private key. The Mac filters with this before sending; the
 * host runs it again on what arrives, and refuses a file it would change.
 * The Mac also names the shared connections' tokens (§28), which only it knows.
 *
 * Files are read as latin1, so every byte that stays is the byte that was there.
 */

export type Dropped = { key: string; text: string };

/** What a connected token kept out of one file when it last went: key names, or the whole `file`. */
export type WentWithout = string[] | 'file';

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

const KEY_FILE = /\.(p12|pfx|jks|keystore|ppk)$/;
/** Formats that a cut line breaks. */
const STRUCTURED = /\.(json|jsonc|json5|ya?ml|toml|xml|ini|cfg|conf|properties)$/;
/** The names a VPN config or a private key is kept under. Source and documents are not looked into. */
const MAY_HOLD = /\.(ovpn|conf|cfg|ini|txt|key|pem|p12|pfx|jks|keystore|ppk)$|^[^.]+$/;

function isVpnConfig(name: string, text: string): boolean {
  if (name.endsWith('.ovpn')) return true;
  // WireGuard: an interface section with its key.
  if (/^\s*\[Interface\]/im.test(text) && /^\s*PrivateKey\s*=/im.test(text)) return true;
  // OpenVPN: a remote, and either `client` or a tunnel device, or inline key blocks.
  if (/^\s*remote\s+\S+/m.test(text) && /^\s*(client\s*$|dev\s+(tun|tap))/m.test(text)) return true;
  return /^<(tls-auth|tls-crypt|tls-crypt-v2)>/m.test(text);
}

/** Why an entry stays behind, and the names to say it under: the entry's own and the one that did it. Never a value. */
function entryReason(entry: EnvEntry, entryLines: string[], connected: (name: string | null, text: string) => boolean): { why: LeftOutWhy; names: string[] } | null {
  const lines = entryLines.map((l) => l.replace(/[\r\0]/g, ''));
  const text = lines.join('\n');
  // Every line, and every assignment on it: `declare -x`, `A=1 B=2`, a line inside a quoted value.
  const all = lines.flatMap(assignments);
  const hit = (why: LeftOutWhy, name?: string) => ({ why, names: [...new Set([entry.name, name].filter((n): n is string => Boolean(n)))] });
  if (holdsPrivateKey(text)) return hit('private-key');
  const vpn = all.find((a) => vpnName(a.name));
  if (vpn || WIREGUARD_KEY.test(text) || TAILSCALE_KEY.test(text)) return hit('vpn', vpn?.name);
  const named = all.find((a) => isWithheldFromCloud(a.name, a.value));
  const token = entry.name !== null ? isWithheldFromCloud(entry.name, entry.value) : carriesGithubToken(entry.bare) || carriesFlyToken(entry.bare);
  if (named || token || carriesGithubToken(text) || carriesFlyToken(text)) return hit('token', named?.name);
  return connected(entry.name, text) ? hit('connection') : null;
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

export const mayHoldSecret = (path: string): boolean => MAY_HOLD.test(foldName(path.split('/').pop()!));

/** A file of the checkout that is a VPN config or holds a private key: a snapshot leaves it out unless it is committed. */
export function secretFile(path: string, bytes: Buffer): 'vpn' | 'private-key' | null {
  if (!mayHoldSecret(path)) return null;
  const name = foldName(path.split('/').pop()!);
  if (KEY_FILE.test(name)) return 'private-key';
  const text = bytes.toString('latin1').replace(/\0/g, '');
  if (isVpnConfig(name, text) || WIREGUARD_KEY.test(text)) return 'vpn';
  return holdsPrivateKey(text) ? 'private-key' : null;
}

const whole = (file: string, why: LeftOutWhy): Filtered => ({ content: null, left: [{ file, why }], dropped: [] });

/** Read a line at a time, so a line can be left out of it. Anything else goes whole or not at all. */
function lineBased(path: string, target: string, text: string): boolean {
  const name = foldName(path.split('/').pop()!);
  if (!(isScrubName(path) || name.endsWith('.env') || name === '.dev.vars')) return false;
  // Named like an env file, written like something else: a cut line would leave it unreadable.
  if (STRUCTURED.test(name) || STRUCTURED.test(foldName(target.split('/').pop()!))) return false;
  return !/^(?:\u00ef\u00bb\u00bf)?\s*(?:\{|<|\[\s*[{["\d\]])/.test(text);
}

/**
 * `target` is where `path` leads when it is a link: the bytes are that file's, so its name is judged too.
 * `shared`: connected tokens, which no copy carries (§28). `went`: the file is
 * coming back, and only what was left out when it last went stays here: the
 * entries under those names, or the whole `file`. A token it did not leave out
 * then (no host took connections yet) is the file's like any other value.
 */
export function filterEnvFile(path: string, bytes: Buffer, target: string = path, shared: readonly string[] = [], went?: WentWithout): Filtered {
  const hasToken = (text: string) => shared.some((token) => text.includes(token));
  const holdsShared = (text: string) => !went && hasToken(text);
  const connected = (name: string | null, text: string): boolean => {
    if (!went) return hasToken(text);
    if (went === 'file') return false;
    // A line with no name was noted by its number, which may have moved since.
    return name === null ? went.some((key) => /^line \d+$/.test(key)) && hasToken(text) : went.includes(maskSecrets(name, shared));
  };
  const problem = envPathProblem(path);
  if (problem) return whole(path, problem);
  // A token in the name itself would travel with the file.
  if (carriesGithubToken(path) || carriesFlyToken(path)) return whole(maskTokens(path), 'token');
  if (went === 'file' || holdsShared(path)) return whole(maskSecrets(path, shared), 'connection');
  const name = foldName(path.split('/').pop()!);
  const raw = bytes.toString('latin1');
  // UTF-16 puts a NUL between the letters: the shapes are looked for without them.
  const probe = raw.replace(/\0/g, '');
  if (KEY_FILE.test(name)) return whole(path, 'private-key');
  if (isVpnConfig(name, probe)) return whole(path, 'vpn');
  if (target !== path) {
    const via = secretFile(target, bytes);
    if (via) return whole(path, via);
  }
  const lineByLine = lineBased(path, target, probe);
  if (raw.includes('\0')) {
    // No line can be cut from it as it is: with anything to leave out, the whole file stays.
    if (lineByLine) {
      const read = filterEnvFile(path, Buffer.from(probe.replace(/^(?:\u00ff\u00fe|\u00fe\u00ff)/, ''), 'latin1'), target, shared, went);
      return read.content && !read.left.length ? { content: bytes, left: [], dropped: [] } : whole(path, read.left[0]?.why ?? 'token');
    }
    if (holdsPrivateKey(probe)) return whole(path, 'private-key');
    if (TAILSCALE_KEY.test(probe) || WIREGUARD_KEY.test(probe)) return whole(path, 'vpn');
    if (carriesGithubToken(probe) || carriesFlyToken(probe)) return whole(path, 'token');
    return holdsShared(probe) ? whole(path, 'connection') : { content: bytes, left: [], dropped: [] };
  }
  const { lines, before } = splitLines(raw);
  const blocks = pemBlocks(lines);
  if (!blocks) return whole(path, 'private-key');
  const left: LeftOut[] = [];
  const dropped: Dropped[] = [];
  const kept: number[] = [];
  let skipTo = -1;
  for (const entry of envEntries(lines)) {
    if (entry.end <= skipTo) continue;
    const start = Math.max(entry.start, skipTo + 1);
    let end = entry.end;
    const block = blocks.find(([a, b]) => a <= end && b >= start);
    if (block) end = Math.max(end, block[1]);
    const range = Array.from({ length: end - start + 1 }, (_, i) => start + i);
    const found = block ? { why: 'private-key' as const, names: entry.name ? [entry.name] : [] } : entryReason(entry, range.map((i) => lines[i]!), connected);
    if (!found) {
      kept.push(...range);
      continue;
    }
    // The names are shown to the person: a token used as a name is starred out.
    const key = maskSecrets(found.names.join(', ') || `line ${entry.start + 1}`, shared);
    left.push({ file: path, key, why: found.why });
    dropped.push({ key: maskTokens(entry.name ?? key), text: joinLines(lines, before, range) });
    skipTo = end;
  }
  if (!lineByLine) return left.length ? whole(path, left[0]!.why) : { content: bytes, left, dropped };
  const content = joinLines(lines, before, kept);
  // What a token or key slipped past the entries (a name that is one, say) takes the whole file.
  if (carriesGithubToken(content) || carriesFlyToken(content)) return whole(path, 'token');
  if (holdsShared(content)) return whole(path, 'connection');
  if (holdsPrivateKey(content)) return whole(path, 'private-key');
  return { content: left.length ? Buffer.from(content, 'latin1') : bytes, left, dropped };
}
