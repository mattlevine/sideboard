import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PHONE_IMAGE_MAX_BYTES,
  phoneDirectoryListing,
  phoneFilePreview,
  phoneImageDataUrl,
  phoneMediaReply,
  phoneOpenFileTarget,
  phoneWorktreeRelative,
  type PhoneImageShrink,
} from './phone-media.js';

describe('phoneWorktreeRelative', () => {
  const root = '/tmp/sideboard-wt';

  it('keeps a repo-relative path and strips a line hash', () => {
    expect(phoneWorktreeRelative(root, 'apps/mobile/App.tsx#L12')).toBe('apps/mobile/App.tsx');
    expect(phoneWorktreeRelative(root, './shot.png')).toBe('shot.png');
  });

  it('strips sideboard://file deep links used as markdown image srcs', () => {
    expect(
      phoneWorktreeRelative(root, 'sideboard://file/.context/cli/computer-use-1.png'),
    ).toBe('.context/cli/computer-use-1.png');
    expect(
      phoneWorktreeRelative(root, 'sideboard://file/apps/a%20b.png#L1'),
    ).toBe('apps/a b.png');
    expect(phoneWorktreeRelative(root, 'sideboard://file/../secret.png')).toBeNull();
  });

  it('accepts an absolute path inside the worktree and rejects the rest', () => {
    expect(phoneWorktreeRelative(root, '/tmp/sideboard-wt/shot.png')).toBe('shot.png');
    expect(phoneWorktreeRelative(root, 'file:///tmp/sideboard-wt/a%20b.png')).toBe('a b.png');
    expect(phoneWorktreeRelative(root, '/etc/passwd')).toBeNull();
    expect(phoneWorktreeRelative(root, '../secret.png')).toBeNull();
  });
});

describe('phoneOpenFileTarget', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('finds a file in the folder linked by its absolute path without the slash', () => {
    dir = mkdtempSync(join(tmpdir(), 'sideboard-phone-open-'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'a.ts'), 'a');
    expect(phoneOpenFileTarget(dir, `${dir.slice(1)}/src/a.ts`)).toBe('src/a.ts');
    expect(phoneOpenFileTarget(dir, `${dir}/src/a.ts`)).toBe('src/a.ts');
    expect(phoneOpenFileTarget(dir, 'src/a.ts')).toBe('src/a.ts');
  });

  it('does not swap a missing file for another when the path had its slash', () => {
    dir = mkdtempSync(join(tmpdir(), 'sideboard-phone-open-'));
    writeFileSync(join(dir, 'report.txt'), 'other');
    // A missing path in the folder whose own name spells the folder again.
    const missing = `${dir.slice(1)}/report.txt`;
    expect(phoneOpenFileTarget(dir, `${dir}/${missing}`)).toBe(missing);
  });

  it('never leaves the folder', () => {
    dir = mkdtempSync(join(tmpdir(), 'sideboard-phone-open-'));
    // `/etc/hosts` exists on the Mac; the phone gets the in-folder path, which does not.
    expect(phoneOpenFileTarget(dir, 'etc/hosts')).toBe('etc/hosts');
    expect(phoneOpenFileTarget(dir, '/etc/hosts')).toBeNull();
  });
});

describe('phoneImageDataUrl', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('inlines a small png and skips a file outside the worktree', async () => {
    dir = mkdtempSync(join(tmpdir(), 'phone-image-'));
    mkdirSync(join(dir, 'shots'));
    writeFileSync(join(dir, 'shots', 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const url = await phoneImageDataUrl(dir, 'shots/a.png');
    expect(url?.startsWith('data:image/png;base64,')).toBe(true);
    expect(
      (await phoneImageDataUrl(dir, 'sideboard://file/shots/a.png'))?.startsWith('data:image/png;base64,'),
    ).toBe(true);
    expect(await phoneImageDataUrl(dir, '/etc/passwd.png')).toBeNull();
    expect(await phoneImageDataUrl(dir, 'notes.txt')).toBeNull();
    expect(await phoneImageDataUrl(dir, 'shots/gone.png')).toBeNull();
  });

  it('sends a downsized jpeg when the original is over the relay cap', async () => {
    dir = mkdtempSync(join(tmpdir(), 'phone-image-'));
    writeFileSync(join(dir, 'big.png'), Buffer.alloc(PHONE_IMAGE_MAX_BYTES + 1, 1));
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const seen: string[] = [];
    const shrink: PhoneImageShrink = async (source, target) => {
      seen.push(source, target);
      writeFileSync(target, jpeg);
    };
    expect(await phoneImageDataUrl(dir, 'big.png', { shrink })).toBe(
      `data:image/jpeg;base64,${jpeg.toString('base64')}`,
    );
    expect(seen[0]).toBe(join(dir, 'big.png'));
    // The copy is written outside the worktree.
    expect(seen[1]?.startsWith(dir)).toBe(false);
  });

  it('keeps the cap as the final guard and returns null when shrinking fails', async () => {
    dir = mkdtempSync(join(tmpdir(), 'phone-image-'));
    writeFileSync(join(dir, 'big.png'), Buffer.alloc(PHONE_IMAGE_MAX_BYTES + 1, 1));
    const tooBig: PhoneImageShrink = async (_source, target) => {
      writeFileSync(target, Buffer.alloc(PHONE_IMAGE_MAX_BYTES + 1, 2));
    };
    const fails: PhoneImageShrink = async () => {
      throw new Error('sips failed');
    };
    expect(await phoneImageDataUrl(dir, 'big.png', { shrink: tooBig })).toBeNull();
    expect(await phoneImageDataUrl(dir, 'big.png', { shrink: fails })).toBeNull();
  });

  it.skipIf(process.platform !== 'darwin')('shrinks a real over-cap image with sips', async () => {
    dir = mkdtempSync(join(tmpdir(), 'phone-image-'));
    // 24-bit uncompressed BMP, 1000x600 ≈ 1.8 MB: over the cap, like a computer-use screenshot.
    const width = 1000;
    const height = 600;
    const row = width * 3;
    const pixels = row * height;
    const bmp = Buffer.alloc(54 + pixels);
    bmp.write('BM', 0, 'ascii');
    bmp.writeUInt32LE(bmp.length, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(width, 18);
    bmp.writeInt32LE(height, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(24, 28);
    bmp.writeUInt32LE(pixels, 34);
    for (let i = 54; i < bmp.length; i++) bmp[i] = (i * 7) & 0xff;
    writeFileSync(join(dir, 'shot.bmp'), bmp);
    expect(bmp.length).toBeGreaterThan(PHONE_IMAGE_MAX_BYTES);
    const url = await phoneImageDataUrl(dir, 'shot.bmp');
    expect(url?.startsWith('data:image/jpeg;base64,')).toBe(true);
    expect(Buffer.from(url!.split(',')[1] ?? '', 'base64').length).toBeLessThanOrEqual(PHONE_IMAGE_MAX_BYTES);
  });
});

describe('phoneMediaReply', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('sends the image, or marks a file that is gone', async () => {
    dir = mkdtempSync(join(tmpdir(), 'phone-media-reply-'));
    writeFileSync(join(dir, 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const sent = await phoneMediaReply(dir, 'c1', 'a.png');
    expect(sent.dataUrl?.startsWith('data:image/png;base64,')).toBe(true);
    expect(sent.missing).toBeUndefined();
    expect(await phoneMediaReply(dir, 'c1', 'gone.png')).toEqual({ op: 'media', chatId: 'c1', path: 'gone.png', missing: true });
    expect(await phoneMediaReply(null, 'c1', 'a.png')).toEqual({ op: 'media', chatId: 'c1', path: 'a.png', missing: true });
    // Present but not an image: not "gone".
    writeFileSync(join(dir, 'notes.txt'), 'hi');
    expect(await phoneMediaReply(dir, 'c1', 'notes.txt')).toEqual({ op: 'media', chatId: 'c1', path: 'notes.txt' });
  });
});

describe('phoneFilePreview', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('lists a folder and reads text and svg without leaving the worktree', async () => {
    dir = mkdtempSync(join(tmpdir(), 'phone-file-'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'a.ts'), 'export const n = 1;\n');
    writeFileSync(join(dir, 'src', 'b.ts'), 'export const m = 2;\n');
    writeFileSync(join(dir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(phoneDirectoryListing(dir, 'src')?.content).toBe('a.ts\nb.ts');
    expect((await phoneFilePreview(dir, 'src', 'dir'))?.directory).toBe(true);
    expect((await phoneFilePreview(dir, 'src/a.ts', 'file'))?.content).toContain('export const n = 1');
    const svg = await phoneFilePreview(dir, 'icon.svg', 'file');
    expect(svg?.encoding).toBe('utf8');
    expect(svg?.mime).toBe('image/svg+xml');
    expect(svg?.content.startsWith('<svg')).toBe(true);
  });
});
