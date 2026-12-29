import { parseSideboardFileLink } from './chat-open-link';
import { imageMimeType, isImagePath } from './language';

/** Data URLs are large (a screenshot is MBs of base64): keep the most recently used few. */
const CACHE_MAX = 48;
const cache = new Map<string, Promise<string | null>>();

/** Relative worktree path when `src` is a sideboard://file image link. */
export function sideboardFileImagePath(src: string): string | null {
  const link = parseSideboardFileLink(src);
  // Images load through the workspace reader, so only workspace ones.
  if (!link || link.path.startsWith('/') || !isImagePath(link.path)) return null;
  return link.path;
}

/** Worktree-relative image path (shared with the phone transcript in core). */
export { worktreeImagePath } from '@sideboard/tool-images';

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
