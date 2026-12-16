import { randomBytes } from 'node:crypto';
import { generateSigningKeyPair } from '../keys.js';
import { newMachineToken } from '../host/launch-bearers.js';
import { BOOT_KEY_PATH, BOOT_TOKEN_PATH, REKEY_COMMAND } from '../sprites/boot-key.js';
import type { ExecHandler, FakeSprite } from './fake-sprites.js';

/**
 * What `sideboard-rekey` does inside a workspace Sprite (sprites/boot-key.ts),
 * for the fake: a fresh Ed25519 key and machine token in tmpfs, and one JSON
 * line with the public key and the token's hash. Only root may run it.
 */
export function rekeyHandler(opts: { output?: (s: FakeSprite) => string } = {}): ExecHandler {
  return (s, argv, user) => {
    if (argv.join(' ') !== REKEY_COMMAND.join(' ')) return null;
    if (user !== 'root') return { exitCode: 1, stdout: '', stderr: 'rekey: must run as root' };
    const key = generateSigningKeyPair();
    const token = newMachineToken();
    s.tmpfs.set(BOOT_KEY_PATH, key.secretKey);
    s.tmpfs.set(BOOT_TOKEN_PATH, token.token);
    const line = opts.output?.(s) ?? JSON.stringify({ v: 1, sprite: s.name, boot: randomBytes(8).toString('hex'), bootKey: key.publicKey, tokenHash: token.tokenHash });
    return { exitCode: 0, stdout: `${line}\n`, stderr: '' };
  };
}

/** What the workspace host reads from tmpfs at boot: its key and token. */
export function bootCredentials(s: FakeSprite): { secretKey: string; token: string } {
  const secretKey = s.tmpfs.get(BOOT_KEY_PATH);
  const token = s.tmpfs.get(BOOT_TOKEN_PATH);
  if (!secretKey || !token) throw new Error(`${s.name} has no boot credentials (not rekeyed, or stopped since)`);
  return { secretKey, token };
}
