/**
 * What a private key or a VPN credential looks like (docs/system/self-hosted-cloud.md
 * §25.5, §25.9). Shared by the env-file filter and the file mirror. No Node
 * `fs` or `git` here.
 */

export const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
export const PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const PUTTY = /PuTTY-User-Key-File-\d/;
export const WIREGUARD_KEY = /^\s*(?:PrivateKey|PresharedKey)\s*=\s*[A-Za-z0-9+/]{43}=/im;
export const TAILSCALE_KEY = /\btskey-[A-Za-z0-9-]{10,}/;
const VPN_PARTS = new Set(['VPN', 'OPENVPN', 'OVPN', 'WG', 'WIREGUARD', 'TAILSCALE']);

/**
 * `-----BEGIN … PRIVATE KEY-----` written in base64, as CI variables often hold
 * it. Each long run is decoded, so blank lines or spaces encoded in front of the
 * key do not hide it.
 */
function encodedPem(value: string): boolean {
  for (const run of value.match(/[A-Za-z0-9+/]{40,}/g) ?? []) {
    if (PEM_BEGIN.test(Buffer.from(run.slice(0, 400), 'base64').toString('latin1'))) return true;
  }
  return false;
}

export const holdsPrivateKey = (text: string): boolean => PEM_BEGIN.test(text) || PUTTY.test(text) || encodedPem(text);

export const vpnName = (name: string): boolean => {
  const upper = name.toUpperCase();
  return upper === 'TS_AUTHKEY' || upper.split(/[_.-]/).some((part) => VPN_PARTS.has(part));
};

/**
 * Lines split on LF, CRLF or a lone CR. A CRLF line keeps its `\r`, as a split
 * on `\n` would leave it; `before[i]` is what stood in front of line `i`.
 */
export function splitLines(text: string): { lines: string[]; before: string[] } {
  const parts = text.split(/(\n|\r(?!\n))/);
  return { lines: parts.filter((_, i) => i % 2 === 0), before: ['', ...parts.filter((_, i) => i % 2 === 1)] };
}

/** The lines at `keep`, with the line endings they had. */
export const joinLines = (lines: string[], before: string[], keep: number[]): string => keep.map((i, n) => (n ? before[i] : '') + lines[i]).join('');
