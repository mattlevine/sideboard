import type { ChatPreviewFields } from '@sideboard-ai/core';

/** Hovering the same chat again within this window does not hit IPC. */
export const CHAT_PREVIEW_TTL_MS = 5_000;

type Entry = {
  at: number;
  /** `thread.updatedAt` when fetched — a newer turn invalidates early. */
  version: string;
  value: ChatPreviewFields | null;
};

export interface ChatPreviewCache {
  peek(id: string, version: string, now?: number): ChatPreviewFields | null | undefined;
  load(id: string, version: string): Promise<ChatPreviewFields | null>;
}

export function createChatPreviewCache(
  fetcher: (id: string) => Promise<ChatPreviewFields | null>,
  opts?: { ttlMs?: number; now?: () => number; max?: number },
): ChatPreviewCache {
  const ttl = opts?.ttlMs ?? CHAT_PREVIEW_TTL_MS;
  const clock = opts?.now ?? Date.now;
  const max = opts?.max ?? 64;
  const entries = new Map<string, Entry>();
  const inflight = new Map<string, Promise<ChatPreviewFields | null>>();

  function fresh(id: string, version: string, now: number): Entry | null {
    const e = entries.get(id);
    if (!e || e.version !== version || now - e.at > ttl) return null;
    return e;
  }

  return {
    peek(id, version, now = clock()) {
      const e = fresh(id, version, now);
      return e ? e.value : undefined;
    },
    load(id, version) {
      const hit = fresh(id, version, clock());
      if (hit) return Promise.resolve(hit.value);
      const key = `${id}\u0000${version}`;
      const pending = inflight.get(key);
      if (pending) return pending;
      const p = fetcher(id)
        .catch(() => null)
        .then((value) => {
          inflight.delete(key);
          entries.delete(id);
          entries.set(id, { at: clock(), version, value });
          while (entries.size > max) entries.delete(entries.keys().next().value as string);
          return value;
        });
      inflight.set(key, p);
      return p;
    },
  };
}
