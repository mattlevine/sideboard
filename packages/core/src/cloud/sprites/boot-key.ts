import { isPublicKey } from '../keys.js';

/**
 * The per-boot credential of a workspace Sprite (docs/system/self-hosted-cloud.md
 * §21.3, §21.4). Nothing secret is ever written into a Sprite from outside:
 * `fs/write` would start a stopped one, and a written file would outlive the
 * boot. Instead, at every start the host runs `sideboard-rekey` as root over
 * the Sprites exec API (authenticated to Fly with the host token). Inside, it:
 *
 * 1. generates an Ed25519 key and a machine token in tmpfs
 *    (`/run/sideboard/boot/boot.key`, `/run/sideboard/boot/machine-token`, 0600 `sideboard`),
 *    replacing any earlier ones, so a Sprite resumed from a suspend drops the
 *    old pair from use;
 * 2. prints one JSON line: the public key and the token's **hash** only.
 *
 * The host pins both for this boot. The workspace host presents the key as
 * the TLS 1.3 client certificate inside the pinned TLS, and the router
 * accepts a machine token only on a channel authenticated by that machine's
 * pinned key: workspace B's valid token over A's channel gets 401 (S2 check 2
 * on Sprites). The token itself never crosses the Sprites API, and neither
 * leaves tmpfs, so no checkpoint holds them; a stop or suspend makes the host
 * forget the pin (§21.3, "Invalidation and resume").
 */

export const REKEY_COMMAND = ['/usr/local/bin/sideboard-rekey'];
/** Non-secret boot files the host writes to the Sprite's disk at create: the host's pin and workspace.json. */
export const SPRITE_BOOT_DIR = '/var/lib/sideboard/boot';
export const BOOT_KEY_PATH = '/run/sideboard/boot/boot.key';
export const BOOT_TOKEN_PATH = '/run/sideboard/boot/machine-token';

export type BootPin = { sprite: string; boot: string; bootKey: string; tokenHash: string };

/** The one line `sideboard-rekey` prints, checked field by field. Anything else pins nothing (the start fails closed). */
export function parseRekey(stdout: string, sprite: string): BootPin {
  const line = stdout.trim().split('\n').at(-1) ?? '';
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new Error('rekey printed no JSON');
  }
  if (v.v !== 1) throw new Error('rekey: unknown version');
  if (v.sprite !== sprite) throw new Error('rekey: answered for another Sprite');
  if (typeof v.boot !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(v.boot)) throw new Error('rekey: bad boot id');
  if (!isPublicKey(v.bootKey)) throw new Error('rekey: bad boot key');
  if (typeof v.tokenHash !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(v.tokenHash)) throw new Error('rekey: bad token hash');
  return { sprite, boot: v.boot, bootKey: v.bootKey, tokenHash: v.tokenHash };
}
