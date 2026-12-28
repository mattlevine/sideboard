import { readMirrorList, readMirrorPage, type MirrorRequester } from '../../packages/core/src/cloud/client/mirror-client';
import type { MirrorProject, MirrorRow, MirrorTranscript } from '../../packages/core/src/cloud/mirror-wire';
import type { PhoneSend } from './phone-cloud-chat';
import type { PhoneNewChat } from './phone-cloud-new';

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

/**
 * A project on the Mac's own live list. A **Keep on this Mac** one has its name
 * only. One whose id the cloud host does not list needs the Mac.
 */
export type PhoneMacProject = { id?: string; name: string };

/** `gone`: by chat id, the host time the Mac's live list was found without it. `notSent`: chats with a message that was not. */
export type PhoneMirrorView = { rows: MirrorRow[]; macOnline: boolean; gone?: Record<string, number>; notSent?: string[]; projects?: MirrorProject[]; macProjects?: PhoneMacProject[]; starting?: PhoneNewChat[]; oldHost?: true; orchestration?: true; /** From the Mac's live list: cloud copies with no entry of their own. */ cloudRetired?: string[] };

/** How many chats' newest pages are kept: a page is at most 180 KB. */
export const CACHED_CHATS = 12;
const GONE_KEPT = 500;
const LIST_KEY = 'sideboard.cloud-mirror';
/** The person's own sends (C10), apart from the list: deleted with it. */
const SENDS_KEY = 'sideboard.cloud-sends';
const SENDS_KEPT = 50;
/** New chats asked for and not yet started (C11): deleted with the list too. */
const NEW_KEY = 'sideboard.cloud-new-chats';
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

/** `clock`: the host's time less this phone's. */
type Saved = { rows: MirrorRow[]; macOnline: boolean; chats: string[]; gone?: Record<string, number>; clock?: number; projects?: MirrorProject[]; macProjects?: PhoneMacProject[]; oldHost?: true; orchestration?: true; cloudRetired?: string[] };
const empty = (): Saved => ({ rows: [], macOnline: false, chats: [] });

/** `createWaitMs`: how long a create waits for its answer, when a test shortens it (phone-cloud-new.ts). */
export function phoneMirrorCache(storage: PhoneMirrorStorage, changed: () => void, createWaitMs?: number) {
  let saved = empty();
  /** Bumped by `clear`: what was read before it is not kept after. */
  let generation = 0;
  let writing: Promise<unknown> = Promise.resolve();
  let loaded = false;
  /** The chats on the Mac's last live list, and those of projects it keeps to itself. In memory only. */
  let seen = new Set<string>();
  const macOnly = new Set<string>();
  let sends: PhoneSend[] = [];
  let starting: PhoneNewChat[] = [];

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
  function setList({ rows, macOnline, projects, now: hostNow, oldHost, orchestration }: Awaited<ReturnType<typeof readMirrorList>>): void {
    const listed = new Set(rows.flatMap((r) => r.chats.map((c) => c.chatId)));
    const gone = saved.chats.filter((id) => !listed.has(id));
    saved = withoutKept({ ...saved, rows, macOnline, projects, oldHost, orchestration, chats: saved.chats.filter((id) => listed.has(id)), ...(hostNow === undefined ? {} : { clock: hostNow - Date.now() }) });
    if (gone.length) void drop(gone);
    void saveList();
    changed();
  }

  /**
   * The host's copy without what is now Keep on this Mac: it may be from before
   * that, and the Mac may go off before the host drops it. Known by name only,
   * so one the Mac's list has by id (a second project of that name) stays.
   */
  function withoutKept(list: Saved): Saved {
    const keptNames = new Set(list.macProjects?.filter((p) => !p.id).map((p) => p.name));
    if (!keptNames.size) return list;
    const synced = new Set(list.macProjects?.map((p) => p.id));
    const kept = (id: string, name: string) => keptNames.has(name) && !synced.has(id);
    return { ...list, rows: list.rows.filter((r) => !kept(r.projectId, r.project)), ...(list.projects ? { projects: list.projects.filter((p) => !kept(p.id, p.name)) } : {}) };
  }

  return {
    createWaitMs,

    view: (): PhoneMirrorView => {
      const notSent = [...new Set(sends.filter((s) => !s.dismissed && (s.state === 'refused' || s.state === 'dropped' || s.state === 'lost')).map((s) => s.chatId))];
      return { rows: saved.rows, macOnline: saved.macOnline, gone: saved.gone, ...(notSent.length ? { notSent } : {}), ...(saved.projects?.length ? { projects: saved.projects } : {}), ...(saved.macProjects?.length ? { macProjects: saved.macProjects } : {}), ...(saved.orchestration ? { orchestration: true as const } : {}), ...(starting.length ? { starting } : {}), ...(saved.oldHost ? { oldHost: true as const } : {}), ...(saved.cloudRetired?.length ? { cloudRetired: saved.cloudRetired } : {}) };
    },

    sends: (): PhoneSend[] => sends,

    starting: (): PhoneNewChat[] => starting,

    /** Change the saved new chats. Resolves once they are on disk. */
    updateStarting(change: (now: PhoneNewChat[]) => PhoneNewChat[]): Promise<void> {
      starting = change(starting);
      const value = JSON.stringify(starting);
      changed();
      return write(() => storage.setItem(NEW_KEY, value));
    },

    /** Change the saved sends; dismissed and delivered ones go first when there are too many. */
    updateSends(change: (now: PhoneSend[]) => PhoneSend[]): void {
      let next = change(sends);
      for (const drop of [(s: PhoneSend) => Boolean(s.dismissed), (s: PhoneSend) => s.state === 'delivered', () => true]) {
        const extra = next.length - SENDS_KEPT;
        if (extra <= 0) break;
        const oldest = new Set(next.filter(drop).slice(0, extra));
        next = next.filter((s) => !oldest.has(s));
      }
      const value = JSON.stringify(next);
      if (value === JSON.stringify(sends)) return;
      sends = next;
      void write(() => storage.setItem(SENDS_KEY, value));
      changed();
    },

    /**
     * The Mac this copy came from sent its live list at `at` (this phone's time).
     * A chat it no longer names was archived or deleted: a copy made before then
     * must not bring it back when the Mac goes off. Of a chat in a project kept
     * on that Mac (`keptChatIds`) nothing is saved, not even its id.
     */
    saw(liveChatIds: string[], at: number, keptChatIds: string[] = []): void {
      if (!loaded) return;
      const live = new Set(liveChatIds);
      const when = at + (saved.clock ?? 0);
      for (const id of keptChatIds) macOnly.add(id);
      const gone = { ...saved.gone };
      for (const id of seen) if (!live.has(id) && !macOnly.has(id)) gone[id] ??= when;
      // And those a copy made before then names, which the phone may never have seen live.
      for (const row of saved.rows) {
        if (row.syncedAt >= when) continue;
        for (const { chatId } of row.chats) if (!live.has(chatId) && !macOnly.has(chatId) && (gone[chatId] ?? -1) < row.syncedAt) gone[chatId] = when;
      }
      for (const id of [...live, ...macOnly]) delete gone[id];
      seen = live;
      const kept = Object.fromEntries(Object.entries(gone).sort(([, a], [, b]) => b - a).slice(0, GONE_KEPT));
      if (JSON.stringify(kept) === JSON.stringify(saved.gone ?? {})) return;
      saved = { ...saved, gone: kept };
      void saveList();
      changed();
    },

    /** The cloud copies that Mac lists nowhere, kept so they stay unlisted with it off. */
    sawRetired(keys: string[]): void {
      if (!loaded || JSON.stringify(keys) === JSON.stringify(saved.cloudRetired ?? [])) return;
      saved = { ...saved, cloudRetired: keys };
      void saveList();
      changed();
    },

    /**
     * The projects on the live list of the Mac this copy came from, saved on
     * this phone only: with that Mac off, one the host does not list is shown as
     * needing it. Of a project kept on that Mac, its name and nothing else.
     */
    sawProjects(live: { id?: string; name: string; kept?: boolean }[]): void {
      if (!loaded) return;
      const macProjects = live.flatMap((p): PhoneMacProject[] => (p.kept ? [{ name: p.name }] : p.id ? [{ id: p.id, name: p.name }] : []));
      const next = withoutKept({ ...saved, macProjects });
      if (JSON.stringify(next) === JSON.stringify(saved)) return;
      saved = next;
      void saveList();
      changed();
    },

    async load(): Promise<void> {
      const made = generation;
      const raw = await storage.getItem(LIST_KEY).catch(() => null);
      const kept = await storage.getItem(SENDS_KEY).catch(() => null);
      const asked = await storage.getItem(NEW_KEY).catch(() => null);
      loaded = true;
      if (made !== generation) return;
      try {
        if (kept) sends = JSON.parse(kept) as PhoneSend[];
        if (asked) starting = JSON.parse(asked) as PhoneNewChat[];
      } catch {
        // Unreadable: what is sent next replaces it.
      }
      if (!raw) return;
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
      if (list && made === generation) setList(list);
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
      sends = [];
      starting = [];
      seen = new Set();
      macOnly.clear();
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
        await storage.removeItem(SENDS_KEY);
        await storage.removeItem(NEW_KEY);
      });
    },

    /** For a test: every write so far is on disk. */
    settled: () => writing,
  };
}

export type PhoneMirrorCache = ReturnType<typeof phoneMirrorCache>;
