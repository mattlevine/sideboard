import { useEffect, useRef, useState } from 'react';

type Listener = (url: string | null) => void;

const values = new Map<string, string | null>();
/** Keys the Mac answered with "that file is gone" (not merely too large or unreadable). */
const missing = new Set<string>();
const listeners = new Map<string, Set<Listener>>();
/** Asked of the Mac and not answered yet, with when. */
const inflight = new Map<string, number>();
/** Told when the link drops: image loaders stop showing Loading…, a Proof answer stops showing Sending…. */
const dropListeners = new Set<() => void>();

/** How long a `media` ask may go unanswered before it can be asked again. */
export const IMAGE_WAIT_MS = 20_000;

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
  inflight.delete(key);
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
 * True when this image should be asked of the Mac now: nothing cached, and no ask in flight
 * (or the last one is older than IMAGE_WAIT_MS). Records the ask.
 */
export function claimImageRequest(key: string, now = Date.now()): boolean {
  if (values.has(key)) return false;
  const at = inflight.get(key);
  if (at !== undefined && now - at < IMAGE_WAIT_MS) return false;
  inflight.set(key, now);
  return true;
}

/** The link dropped (offline, expired session, closed socket): no answer is coming for asks in flight. */
export function dropPendingImages(): void {
  inflight.clear();
  for (const listener of [...dropListeners]) listener();
}

/** Called when the link drops. Returns the unsubscribe. */
export function watchLinkDrop(listener: () => void): () => void {
  dropListeners.add(listener);
  return () => {
    dropListeners.delete(listener);
  };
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
): { url: string | null | undefined; missing: boolean; stalled: boolean; retry: () => void } {
  const key = path ? imageCacheKey(chatId, path) : '';
  const [url, setUrl] = useState<string | null | undefined>(() => (key ? peekImage(key) : null));
  /** No answer within IMAGE_WAIT_MS, or the link dropped. `retry` asks again. */
  const [stalled, setStalled] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Callers pass a fresh function each render. A ref keeps the wait timer from restarting.
  const requestRef = useRef(onRequest);
  requestRef.current = onRequest;
  useEffect(() => {
    setStalled(false);
    if (!key) {
      setUrl(null);
      return;
    }
    setUrl(peekImage(key));
    return watchImage(key, setUrl);
  }, [key]);
  const waiting = Boolean(key && path && load && url === undefined && !stalled);
  useEffect(() => {
    if (!waiting || !path || peekImage(key) !== undefined) return;
    requestRef.current?.(path);
    const stall = () => setStalled(true);
    const timer = setTimeout(stall, IMAGE_WAIT_MS);
    const unwatch = watchLinkDrop(stall);
    return () => {
      clearTimeout(timer);
      unwatch();
    };
  }, [waiting, key, path, attempt]);
  const retry = () => {
    setStalled(false);
    setAttempt((n) => n + 1);
  };
  return { url, missing: key ? isImageMissing(key) : false, stalled: stalled && url === undefined, retry };
}
