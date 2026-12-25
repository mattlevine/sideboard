import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeAtomic } from './audit-files.js';

/**
 * The files of the host's copy of the Mac's chats (docs/system/self-hosted-cloud.md
 * §25.7, F12), under `/data/mirror/`. Every file is AES-256-GCM under the
 * mirror key, bound to its own name, and no name on disk says anything: a
 * chat or a session path appears only as its hash.
 */

export const MIRROR_MAX_BYTES = 512 * 1024 * 1024;

export const hashName = (name: string): string => createHash('sha256').update(name).digest('hex').slice(0, 32);

const IV = 12;
const TAG = 16;

function sizeOf(path: string): number {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) return 0;
  if (!stat.isDirectory()) return stat.size;
  return readdirSync(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0);
}

export class MirrorFiles {
  private used: number | null = null;

  constructor(
    private readonly root: string,
    private readonly key: () => Buffer,
    private readonly stopped: () => boolean,
    readonly maxBytes = MIRROR_MAX_BYTES,
  ) {}

  /** Bytes on disk. */
  bytes(): number {
    return (this.used ??= sizeOf(this.root));
  }

  /** `always`: past the cap too, for the list, which must be able to drop what it names. */
  write(name: string, data: Buffer, always = false): void {
    if (this.stopped()) return;
    const path = join(this.root, name);
    const iv = randomBytes(IV);
    const cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    cipher.setAAD(Buffer.from(name));
    const body = Buffer.concat([cipher.update(data), cipher.final()]);
    const sealed = Buffer.concat([iv, cipher.getAuthTag(), body]);
    const before = sizeOf(path);
    const after = this.bytes() - before + sealed.length;
    if (!always && after > this.maxBytes && sealed.length > before) throw new Error('the mirror on your cloud host is full');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeAtomic(path, sealed);
    this.used = after;
  }

  read(name: string): Buffer | null {
    const path = join(this.root, name);
    if (!existsSync(path)) return null;
    const sealed = readFileSync(path);
    const decipher = createDecipheriv('aes-256-gcm', this.key(), sealed.subarray(0, IV));
    decipher.setAAD(Buffer.from(name));
    decipher.setAuthTag(sealed.subarray(IV, IV + TAG));
    return Buffer.concat([decipher.update(sealed.subarray(IV + TAG)), decipher.final()]);
  }

  json<T>(name: string): T | null {
    const data = this.read(name);
    return data ? (JSON.parse(data.toString('utf8')) as T) : null;
  }

  writeJson(name: string, value: unknown, always = false): void {
    this.write(name, Buffer.from(JSON.stringify(value)), always);
  }

  /** Delete a file or a folder. */
  remove(name: string): void {
    if (this.stopped()) return;
    const path = join(this.root, name);
    const size = sizeOf(path);
    const used = this.bytes();
    rmSync(path, { recursive: true, force: true });
    this.used = used - size;
  }

  list(name: string): string[] {
    const path = join(this.root, name);
    return existsSync(path) ? readdirSync(path) : [];
  }
}
