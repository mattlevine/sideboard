import { parseSideboardFileLink } from './chat-open-link';
import { imageMimeType, isImagePath } from './language';

const cache = new Map<string, Promise<string | null>>();

/** Relative worktree path when `src` is a sideboard://file image link. */
export function sideboardFileImagePath(src: string): string | null {
  const link = parseSideboardFileLink(src);
  if (!link || !isImagePath(link.path)) return null;
  return link.path;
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
  if (!pending) {
    pending = window.sideboard
      .readFile(threadId, relativePath)
      .then((file) => {
        if (file.encoding !== 'base64' || !file.content) return null;
        return `data:${imageMimeType(relativePath)};base64,${file.content}`;
      })
      .catch(() => null);
    cache.set(key, pending);
  }
  return pending;
}

/** Test helper — clears the in-memory data-URL cache. */
export function clearWorktreeImageDataUrlCache(): void {
  cache.clear();
}
