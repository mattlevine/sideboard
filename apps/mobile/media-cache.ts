import { useEffect, useState } from 'react';

type Listener = (url: string | null) => void;

const values = new Map<string, string | null>();
/** Keys the Mac answered with "that file is gone" (not merely too large or unreadable). */
const missing = new Set<string>();
const listeners = new Map<string, Set<Listener>>();

/** Same relative path in two chats can be two different worktree files. */
export function imageCacheKey(chatId: string, src: string): string {
  return `${chatId}\0${src}`;
}

/** `undefined` until the Mac answers. `null` means it could not be shown. */
export function peekImage(key: string): string | null | undefined {
  return values.has(key) ? (values.get(key) ?? null) : undefined;
}

export function publishImage(key: string, url: string | null, opts?: { missing?: boolean }): void {
  if (opts?.missing && !url) missing.add(key);
  else missing.delete(key);
  values.set(key, url);
  for (const listener of listeners.get(key) ?? []) listener(url);
}

export function watchImage(key: string, listener: Listener): () => void {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(listener);
  if (values.has(key)) listener(values.get(key) ?? null);
  return () => {
    set?.delete(listener);
  };
}

/** True when the Mac said the file is no longer in that worktree. */
export function isImageMissing(key: string): boolean {
  return missing.has(key);
}

/**
 * A worktree image the Mac sends over `media`. `url` is undefined until it answers, null when it could not.
 * Asks once `load` is true and nothing is cached. `missing` means the file is gone from the worktree.
 */
export function useMacImage(
  chatId: string,
  path: string | undefined,
  load: boolean,
  onRequest: ((path: string) => void) | undefined,
): { url: string | null | undefined; missing: boolean } {
  const key = path ? imageCacheKey(chatId, path) : '';
  const [url, setUrl] = useState<string | null | undefined>(() => (key ? peekImage(key) : null));
  useEffect(() => {
    if (!key) {
      setUrl(null);
      return;
    }
    setUrl(peekImage(key));
    return watchImage(key, setUrl);
  }, [key]);
  useEffect(() => {
    if (key && path && load && peekImage(key) === undefined) onRequest?.(path);
  }, [key, path, load, onRequest]);
  return { url, missing: key ? isImageMissing(key) : false };
}
