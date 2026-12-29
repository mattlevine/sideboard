import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { readWorktreeFile, readWorktreeFileForUpload } from '../diff/diff.js';

/** Keep a phone frame small enough to cross the relay. Also the guard on a downsized copy. */
export const PHONE_IMAGE_MAX_BYTES = 1_500_000;
/** Longest edge of the JPEG the host sends when the original is over the cap. */
const PHONE_IMAGE_MAX_EDGE = 1600;
const PHONE_TEXT_MAX_BYTES = 180_000;
const PHONE_DIR_MAX = 200;

export type PhoneFilePreview = {
  content: string;
  encoding: 'utf8' | 'base64';
  binary: boolean;
  directory: boolean;
  truncated: boolean;
  mime?: string;
};

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
};

export type PhoneOpenFileRequest = {
  threadId: string;
  path: string;
  directory?: boolean;
  startLine?: number;
  endLine?: number;
};

/** Map a markdown path onto a worktree-relative file. Rejects anything outside that folder. */
export function phoneWorktreeRelative(worktreePath: string, raw: string): string | null {
  let text = raw.trim();
  if (!text) return null;
  // Agents embed screenshots as ![](sideboard://file/.context/cli/….png).
  // That scheme is an open-file deep link — strip it before path checks.
  const sideboardFile = /^sideboard:\/\/file\/([^?#]*)/i.exec(text);
  if (sideboardFile) {
    try {
      text = decodeURIComponent(sideboardFile[1] ?? '');
    } catch {
      text = sideboardFile[1] ?? '';
    }
  } else if (/^file:\/\//i.test(text)) {
    try {
      text = decodeURIComponent(new URL(text).pathname);
    } catch {
      return null;
    }
  }
  text = (text.split('#')[0] ?? text).replace(/\\/g, '/');
  if (!text || text.includes('\0') || text.split('/').includes('..')) return null;
  const root = worktreePath.replace(/\/+$/, '');
  if (!root || root === '/') return null;
  if (text.startsWith('/')) {
    if (text !== root && !text.startsWith(`${root}/`)) return null;
    text = text === root ? '' : text.slice(root.length + 1);
  }
  text = text.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!text || text === '.' || text.startsWith('/')) return null;
  return text;
}

/**
 * The file an `open-file` request names, inside the chat's folder. A link such as
 * `sideboard://file/Users/…` arrives without its leading slash: when nothing is at
 * that relative path, and the absolute one is in the folder, that is the file.
 * A path that came with its slash (or a scheme) is taken as written.
 */
export function phoneOpenFileTarget(worktreePath: string, raw: string): string | null {
  const relative = phoneWorktreeRelative(worktreePath, raw);
  const written = /^(\/|[a-z][a-z0-9+.-]*:)/i.test(raw.trim());
  if (!relative || written || existsSync(join(worktreePath, relative))) return relative;
  const inside = phoneWorktreeRelative(worktreePath, `/${relative}`);
  return inside && existsSync(join(worktreePath, inside)) ? inside : relative;
}

/** The phone reads only the chat's folder; `viewerFromPhoneReply` shows this on the file's tab. */
export const PHONE_FILE_UNAVAILABLE =
  'That file is not in this chat’s folder. If it is elsewhere on your Mac, open it there.';

export function phoneImageMime(relativePath: string): string | null {
  const ext = relativePath.split('.').pop()?.toLowerCase() ?? '';
  return IMAGE_MIME[ext] ?? null;
}

/**
 * Write a phone-sized JPEG of `source` to `target`. Throws when it cannot.
 * Default: macOS `sips` (longest edge PHONE_IMAGE_MAX_EDGE). Elsewhere there is no shrinker.
 */
export type PhoneImageShrink = (source: string, target: string) => Promise<void>;

const execFileAsync = promisify(execFile);

export const sipsShrink: PhoneImageShrink = async (source, target) => {
  if (process.platform !== 'darwin') throw new Error('No image shrinker on this platform.');
  await execFileAsync(
    '/usr/bin/sips',
    ['-s', 'format', 'jpeg', '-s', 'formatOptions', '70', '-Z', String(PHONE_IMAGE_MAX_EDGE), source, '--out', target],
    { timeout: 15_000 },
  );
};

/**
 * A computer-use screenshot is often 2 MB, over the relay cap. Shrink a copy into a temp
 * folder outside the worktree and inline that. The cap still guards the result.
 */
async function shrunkImageDataUrl(source: string, shrink: PhoneImageShrink): Promise<string | null> {
  const dir = mkdtempSync(join(tmpdir(), 'sideboard-phone-image-'));
  try {
    const target = join(dir, 'phone.jpg');
    await shrink(source, target);
    if (statSync(target).size > PHONE_IMAGE_MAX_BYTES) return null;
    return `data:image/jpeg;base64,${readFileSync(target).toString('base64')}`;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Inline a worktree image for the phone, or null when it is missing or not an image.
 * Over PHONE_IMAGE_MAX_BYTES it sends a downsized JPEG instead (null if that fails or is still too large).
 */
export async function phoneImageDataUrl(
  worktreePath: string,
  raw: string,
  opts: { shrink?: PhoneImageShrink } = {},
): Promise<string | null> {
  const relative = phoneWorktreeRelative(worktreePath, raw);
  if (!relative) return null;
  const mime = phoneImageMime(relative);
  if (!mime) return null;
  const source = join(worktreePath, relative);
  let size: number;
  try {
    const st = statSync(source);
    if (!st.isFile()) return null;
    size = st.size;
  } catch {
    return null;
  }
  if (size <= PHONE_IMAGE_MAX_BYTES) {
    try {
      const file = readWorktreeFileForUpload(worktreePath, relative, { maxBytes: PHONE_IMAGE_MAX_BYTES });
      return `data:${mime};base64,${file.contentBase64}`;
    } catch {
      return null;
    }
  }
  return shrunkImageDataUrl(source, opts.shrink ?? sipsShrink);
}

/**
 * Answer to the phone's `media` op. Over the relay cap the host shrinks a copy first
 * (async `sips`), so this can take a moment. `missing` marks a deleted file, which the
 * phone words differently from one that could not be shown.
 */
export async function phoneMediaReply(
  worktreePath: string | null,
  chatId: string,
  path: string,
): Promise<{ op: 'media'; chatId: string; path: string; dataUrl?: string; missing?: true }> {
  const dataUrl = worktreePath ? await phoneImageDataUrl(worktreePath, path).catch(() => null) : null;
  if (dataUrl) return { op: 'media', chatId, path, dataUrl };
  const relative = worktreePath ? phoneWorktreeRelative(worktreePath, path) : null;
  const missing = !worktreePath || !relative || !existsSync(join(worktreePath, relative));
  return { op: 'media', chatId, path, ...(missing ? { missing: true as const } : {}) };
}

/** Names in a worktree folder. Directories end with `/`. */
export function phoneDirectoryListing(
  worktreePath: string,
  relative: string,
): { content: string; truncated: boolean } | null {
  try {
    const entries = readdirSync(join(worktreePath, relative), { withFileTypes: true });
    const dirs = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
    const names = entries
      .map((entry) => entry.name)
      .filter((name) => name && !name.includes('/') && !name.includes('\0'))
      .sort((a, b) => a.localeCompare(b));
    const shown = names.slice(0, PHONE_DIR_MAX);
    const lines = shown.map((name) => (dirs.has(name) ? `${name}/` : name));
    const truncated = names.length > shown.length;
    if (truncated) lines.push(`… ${names.length - shown.length} more`);
    return { content: lines.join('\n'), truncated };
  } catch {
    return null;
  }
}

/** File text, an image data URL, or a directory listing for the phone viewer. */
export async function phoneFilePreview(
  worktreePath: string,
  relative: string,
  kind: 'file' | 'dir',
): Promise<PhoneFilePreview | null> {
  if (kind === 'dir') {
    const listing = phoneDirectoryListing(worktreePath, relative);
    if (!listing) return null;
    return {
      content: listing.content,
      encoding: 'utf8',
      binary: false,
      directory: true,
      truncated: listing.truncated,
    };
  }
  if (relative.toLowerCase().endsWith('.svg')) {
    try {
      const buf = readFileSync(join(worktreePath, relative));
      const truncated = buf.length > PHONE_TEXT_MAX_BYTES;
      return {
        content: buf.subarray(0, PHONE_TEXT_MAX_BYTES).toString('utf8'),
        encoding: 'utf8',
        binary: false,
        directory: false,
        truncated,
        mime: 'image/svg+xml',
      };
    } catch {
      return null;
    }
  }
  const mime = phoneImageMime(relative);
  if (mime) {
    const dataUrl = await phoneImageDataUrl(worktreePath, relative);
    if (!dataUrl) return null;
    return {
      content: dataUrl,
      encoding: 'base64',
      binary: true,
      directory: false,
      truncated: false,
      mime,
    };
  }
  try {
    const file = readWorktreeFile(worktreePath, relative, { maxBytes: PHONE_TEXT_MAX_BYTES });
    return {
      content: file.content,
      encoding: file.encoding,
      binary: file.binary,
      directory: false,
      truncated: file.truncated,
    };
  } catch {
    return null;
  }
}
