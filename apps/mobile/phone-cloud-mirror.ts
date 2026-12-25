import { readMirrorList, readMirrorPage, type MirrorRequester } from '../../packages/core/src/cloud/client/mirror-client';
import type { MirrorRow, MirrorTranscript } from '../../packages/core/src/cloud/mirror-wire';

/**
 * The phone's saved copy of the Mac's mirrored workspaces and chats
 * (docs/system/self-hosted-cloud.md §25.7, F12). Its own storage values, not
 * the client state: Android cannot read back one value near 2 MB, and keeps
 * about 6 MB in all. The list, plus the newest page of the chats last opened.
 * Deleted with the saved list (Lock, removal), and a chat goes when it leaves
 * the list.
 */

export type PhoneMirrorStorage = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
};

export type PhoneMirrorView = { rows: MirrorRow[]; macOnline: boolean };

/** How many chats' newest pages are kept: a page is at most 180 KB. */
export const CACHED_CHATS = 12;
const LIST_KEY = 'sideboard.cloud-mirror';
export const mirrorChatKey = (chatId: string): string => `sideboard.cloud-chat.${chatId}`;

/** What a chat's screen holds: its messages from index `from` on. */
export type ShownChat = { from: number; messages: MirrorTranscript['messages'] };

/**
 * The newest page of a chat over what is shown. Older messages stay only while
 * the two still meet: otherwise those between would be missing without a sign,
 * so the screen starts again from the page.
 */
export function withNewestPage(shown: ShownChat | null, page: ShownChat): ShownChat {
  if (!shown || page.from < shown.from || page.from > shown.from + shown.messages.length) return { from: page.from, messages: page.messages };
  return { from: shown.from, messages: [...shown.messages.slice(0, page.from - shown.from), ...page.messages] };
}

/** An older page before what is shown; left out when the screen moved on and the two no longer meet. */
export function withOlderPage(shown: ShownChat, page: ShownChat): ShownChat {
  if (page.from >= shown.from || page.from + page.messages.length < shown.from) return shown;
  return { from: page.from, messages: [...page.messages.slice(0, shown.from - page.from), ...shown.messages] };
}

type Saved = { rows: MirrorRow[]; macOnline: boolean; chats: string[] };
const empty = (): Saved => ({ rows: [], macOnline: false, chats: [] });

export function phoneMirrorCache(storage: PhoneMirrorStorage, changed: () => void) {
  let saved = empty();
  /** Bumped by `clear`: what was read before it is not kept after. */
  let generation = 0;
  let writing: Promise<unknown> = Promise.resolve();

  /** One storage write at a time, in order. A failed write loses only the cache. */
  function write(task: () => Promise<void>): Promise<void> {
    const next = writing.then(task).catch(() => undefined);
    writing = next;
    return next;
  }

  const saveList = () => {
    const value = JSON.stringify(saved);
    return write(() => storage.setItem(LIST_KEY, value));
  };

  const drop = (chatIds: string[]) => write(async () => {
    for (const id of chatIds) await storage.removeItem(mirrorChatKey(id));
  });

  /** A list from the host: cached chats it no longer names are deleted. */
  function setList(rows: MirrorRow[], macOnline: boolean): void {
    const listed = new Set(rows.flatMap((r) => r.chats.map((c) => c.chatId)));
    const gone = saved.chats.filter((id) => !listed.has(id));
    saved = { rows, macOnline, chats: saved.chats.filter((id) => listed.has(id)) };
    if (gone.length) void drop(gone);
    void saveList();
    changed();
  }

  return {
    view: (): PhoneMirrorView => ({ rows: saved.rows, macOnline: saved.macOnline }),

    async load(): Promise<void> {
      const made = generation;
      const raw = await storage.getItem(LIST_KEY).catch(() => null);
      if (!raw || made !== generation) return;
      try {
        saved = { ...empty(), ...(JSON.parse(raw) as Partial<Saved>) };
      } catch {
        // Unreadable: the next list replaces it.
      }
    },

    /** Read the list from the host. An older host, or one that is held, leaves what was saved. */
    async sync(client: MirrorRequester): Promise<void> {
      const made = generation;
      const list = await readMirrorList(client).catch(() => null);
      if (list && made === generation) setList(list.rows, list.macOnline);
    },

    /** One page from the host; the newest page is kept for reading offline. */
    async read(client: MirrorRequester, chatId: string, before?: number): Promise<MirrorTranscript | null> {
      const made = generation;
      const page = await readMirrorPage(client, chatId, before);
      if (made !== generation || before !== undefined) return page;
      if (!page) {
        saved = { ...saved, chats: saved.chats.filter((id) => id !== chatId) };
        void drop([chatId]);
        void saveList();
        return page;
      }
      const chats = [chatId, ...saved.chats.filter((id) => id !== chatId)];
      const evicted = chats.splice(CACHED_CHATS);
      saved = { ...saved, chats };
      // Evicted pages go before the index stops naming them, and this one is named before it is written:
      // a page the index does not name could not be deleted later.
      if (evicted.length) void drop(evicted);
      void saveList();
      const value = JSON.stringify(page);
      await write(() => storage.setItem(mirrorChatKey(chatId), value));
      return page;
    },

    async cached(chatId: string): Promise<MirrorTranscript | null> {
      await writing;
      if (!saved.chats.includes(chatId)) return null;
      const raw = await storage.getItem(mirrorChatKey(chatId)).catch(() => null);
      try {
        return raw ? (JSON.parse(raw) as MirrorTranscript) : null;
      } catch {
        return null;
      }
    },

    /** Delete the list and every cached chat. */
    clear(): Promise<void> {
      generation += 1;
      const chats = saved.chats;
      saved = empty();
      changed();
      return write(async () => {
        // The stored index too: this process may not have read it.
        const raw = await storage.getItem(LIST_KEY).catch(() => null);
        let stored: string[] = [];
        try {
          stored = raw ? ((JSON.parse(raw) as Partial<Saved>).chats ?? []) : [];
        } catch {
          // Unreadable: the list itself still goes.
        }
        for (const id of new Set([...chats, ...stored])) await storage.removeItem(mirrorChatKey(id));
        await storage.removeItem(LIST_KEY);
      });
    },

    /** For a test: every write so far is on disk. */
    settled: () => writing,
  };
}

export type PhoneMirrorCache = ReturnType<typeof phoneMirrorCache>;
