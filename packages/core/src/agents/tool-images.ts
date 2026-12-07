import type { MessagePart, ThreadMessage } from '../types/thread.js';

/**
 * Which worktree images a turn touched — one rule for the desktop chat (`ToolImageThumbs`)
 * and the phone transcript. Pure string work: no Node imports, so the renderer can alias it.
 */

/** Keep in sync with core `diff/diff.ts` and renderer `lib/language.ts` IMAGE_EXTENSIONS. */
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico']);

const SIDEBOARD_FILE = /^sideboard:\/\/file\/([^?#]*?)\/?(?:#[^?#]*)?$/i;
const MARKDOWN_IMAGE = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?/g;

function isImagePath(path: string): boolean {
  const base = path.split('/').pop()?.toLowerCase() ?? '';
  return base.includes('.') && IMAGE_EXTENSIONS.has(base.split('.').pop() ?? '');
}

function sideboardFileImage(src: string): string | null {
  const match = SIDEBOARD_FILE.exec(src.trim());
  if (!match) return null;
  let path = match[1] ?? '';
  try {
    path = decodeURIComponent(path);
  } catch {
    // Keep the raw path.
  }
  path = path.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!path || path.startsWith('/') || path.split('/').includes('..') || !isImagePath(path)) {
    return null;
  }
  return path;
}

/**
 * Worktree-relative path for an image an agent names in its reply or touches with a tool:
 * a `sideboard://file/…` link, a relative path (`shots/a.png`, `./a.png`), or an absolute
 * path inside `worktreePath`. URLs (`https:`, `data:`, …), `~`, `..`, absolute paths outside
 * the worktree, and non-images return null — only worktree files are read.
 */
export function worktreeImagePath(src: string, worktreePath?: string | null): string | null {
  const linked = sideboardFileImage(src);
  if (linked) return linked;
  let path = src.trim().replace(/[?#].*$/, '');
  if (!path || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('~')) return null;
  try {
    path = decodeURI(path);
  } catch {
    return null;
  }
  if (path.startsWith('/')) {
    const root = worktreePath?.trim().replace(/\/+$/, '');
    if (!root || !path.startsWith(`${root}/`)) return null;
    path = path.slice(root.length + 1);
  }
  path = path.replace(/^(\.\/)+/, '');
  if (!path || path.split('/').includes('..') || !isImagePath(path)) return null;
  return path;
}

/** Worktree-relative paths of the images a reply already draws inline (`![…](path)`). */
export function inlineImagePaths(markdown: string, worktreePath?: string | null): Set<string> {
  const out = new Set<string>();
  for (const m of markdown.matchAll(MARKDOWN_IMAGE)) {
    const rel = worktreeImagePath(m[1] ?? '', worktreePath);
    if (rel) out.add(rel);
  }
  return out;
}

/**
 * Worktree-relative image paths a finished tool read or wrote, in order, once each.
 * Skips an image the reply already draws inline (text parts or `markdown`), so it is not shown twice.
 */
export function toolImagePaths(
  parts: MessagePart[] | undefined,
  worktreePath?: string | null,
  markdown = '',
): string[] {
  if (!parts?.length) return [];
  const prose = [markdown, ...parts.map((p) => (p.type === 'text' ? p.text : ''))].join('\n');
  const inline = inlineImagePaths(prose, worktreePath);
  const seen = new Set<string>();
  for (const p of parts) {
    if (p.type !== 'tool' || !p.filePath || p.status === 'error' || p.status === 'running') continue;
    const rel = worktreeImagePath(p.filePath, worktreePath);
    if (rel && !inline.has(rel)) seen.add(rel);
  }
  return [...seen];
}

/**
 * The last worktree image a tool read or wrote in the chat's latest turn — everything the agent
 * did since the person last spoke (a host keep-alive is not the person). Unlike the chat
 * thumbnails, an image the reply draws inline still counts: Needs you never renders the reply.
 * A path touched again counts at its last touch. Null when that turn touched none: an older
 * turn's image is not "the latest screenshot". Walks back only to that user message, so a long
 * chat stays cheap.
 */
export function latestTurnImagePath(
  messages: ThreadMessage[] | undefined,
  worktreePath?: string | null,
): string | null {
  if (!messages?.length) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.role === 'user' && m.origin !== 'continue') break;
    if (m.role !== 'agent' || !m.parts?.length) continue;
    for (let j = m.parts.length - 1; j >= 0; j--) {
      const p = m.parts[j];
      if (p?.type !== 'tool' || !p.filePath || p.status === 'error' || p.status === 'running') continue;
      const rel = worktreeImagePath(p.filePath, worktreePath);
      if (rel) return rel;
    }
  }
  return null;
}
