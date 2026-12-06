import { parseSideboardFileLink } from './chat-open-link';
import { imageMimeType, isImagePath } from './language';

/** Data URLs are large (a screenshot is MBs of base64): keep the most recently used few. */
const CACHE_MAX = 48;
const cache = new Map<string, Promise<string | null>>();

/** Relative worktree path when `src` is a sideboard://file image link. */
export function sideboardFileImagePath(src: string): string | null {
  const link = parseSideboardFileLink(src);
  if (!link || !isImagePath(link.path)) return null;
  return link.path;
}

/**
 * Worktree-relative path for an image an agent names in its reply or touches with a tool:
 * a `sideboard://file/…` link, a relative path (`shots/a.png`, `./a.png`), or an absolute
 * path inside `worktreePath`. URLs (`https:`, `data:`, …), `~`, `..`, absolute paths outside
 * the worktree, and non-images return null — the main process reads worktree files only.
 */
export function worktreeImagePath(
  src: string,
  worktreePath?: string | null,
): string | null {
  const linked = sideboardFileImagePath(src);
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

/**
 * Load a worktree image as a data URL for markdown `<img>` tags.
 * `sideboard://file/…` is a deep link, not a fetchable src — resolve via readFile.
 */
export function loadWorktreeImageDataUrl(
  threadId: string,
  relativePath: string,
): Promise<string | null> {
  const key = `${threadId}\0${relativePath}`;
  let pending = cache.get(key);
  if (pending) {
    cache.delete(key);
    cache.set(key, pending);
  } else {
    pending = window.sideboard
      .readFile(threadId, relativePath)
      .then((file) => {
        if (file.encoding !== 'base64' || !file.content) return null;
        return `data:${imageMimeType(relativePath)};base64,${file.content}`;
      })
      .catch(() => null)
      .then((url) => {
        // A miss is not cached, so the next mount (e.g. when streaming ends) reads again:
        // the agent may write the file after naming it.
        if (!url && cache.get(key) === pending) cache.delete(key);
        return url;
      });
    cache.set(key, pending);
    while (cache.size > CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  return pending;
}

/** Test helper — clears the in-memory data-URL cache. */
export function clearWorktreeImageDataUrlCache(): void {
  cache.clear();
}
