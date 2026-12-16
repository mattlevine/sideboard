import { randomBytes } from 'node:crypto';
import { chmodSync, chownSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { generateSigningKeyPair } from '../keys.js';
import { newMachineToken } from '../host/launch-bearers.js';
import { BOOT_KEY_PATH, BOOT_TOKEN_PATH } from '../sprites/boot-key.js';

/**
 * `sideboard-rekey`, run by the cloud host as root over the Sprites exec API
 * at every start (docs/system/self-hosted-cloud.md §21.3, sprites/boot-key.ts).
 *
 * It writes a fresh Ed25519 key and machine token to tmpfs, replacing the
 * old pair (a Sprite resumed from a suspend drops it from use), readable by
 * `sideboard` and `egress` (group `sbsvc`) and never by `agent`, and prints
 * one JSON line with the public key and the token's **hash**. The supervisor
 * sees the key change and restarts the services on the new pair. Nothing
 * here touches the disk, so no checkpoint can hold either.
 */

export type RekeyOptions = { sprite: string; bootDir?: string; gid?: number; chown?: boolean; mounts?: string };

/** The filesystem type holding `path`: the longest mount point in /proc/self/mounts that contains it. */
export function fsTypeOf(path: string, mounts: string): string | null {
  let best: { at: string; type: string } | null = null;
  for (const line of mounts.split('\n')) {
    const [, at, type] = line.split(' ');
    if (!at || !type) continue;
    const contains = at === '/' || path === at || path.startsWith(`${at}/`);
    if (contains && (!best || at.length > best.at.length)) best = { at, type };
  }
  return best?.type ?? null;
}

export function rekey(o: RekeyOptions): string {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(o.sprite)) throw new Error('SPRITE_NAME is not a Sprite name');
  const keyPath = o.bootDir ? `${o.bootDir}/boot.key` : BOOT_KEY_PATH;
  const tokenPath = o.bootDir ? `${o.bootDir}/machine-token` : BOOT_TOKEN_PATH;
  // Never on a disk a checkpoint could hold (§21.10): refuse unless the boot dir is tmpfs.
  const type = fsTypeOf(dirname(keyPath), o.mounts ?? readFileSync('/proc/self/mounts', 'utf8'));
  if (type !== 'tmpfs' && type !== 'ramfs') throw new Error(`rekey: ${dirname(keyPath)} is on ${type ?? 'an unknown filesystem'}, not tmpfs`);
  const key = generateSigningKeyPair();
  const token = newMachineToken();
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o750 });
  // The boot dir root:sbsvc 0750, so `sideboard` and `egress` reach the files and `agent` and `sbgw` do not (measured: mkdir alone left it root:root).
  if (o.chown !== false) chownSync(dirname(keyPath), 0, o.gid ?? 10010);
  chmodSync(dirname(keyPath), 0o750);
  if (!o.bootDir) chmodSync(dirname(dirname(keyPath)), 0o755);
  for (const [path, value] of [
    [tokenPath, token.token],
    [keyPath, key.secretKey],
  ] as const) {
    const tmp = `${path}.${randomBytes(4).toString('hex')}`;
    writeFileSync(tmp, `${value}\n`, { mode: 0o640 });
    if (o.chown !== false) chownSync(tmp, 0, o.gid ?? 10010);
    chmodSync(tmp, 0o640);
    renameSync(tmp, path); // the key last: the supervisor restarts the services when it changes
  }
  return JSON.stringify({ v: 1, sprite: o.sprite, boot: randomBytes(8).toString('hex'), bootKey: key.publicKey, tokenHash: token.tokenHash });
}
