import type { CloudNotice } from '../../packages/core/src/cloud/client/mcp-asks';

/**
 * Alerts from the cloud host in Needs you: something to read, with Dismiss.
 * Today these are the host's notices (docs/cloud-preview.md: a spend or
 * machine-hour budget at 80% or reached, a cap hit, an archive waiting for a
 * device). A later kind maps its cards to the same shape. The words come over
 * the sealed session with the host, never in a push. No React Native here, so
 * core's tests run it.
 */
export type PhoneCloudAlert = {
  /** The host's card id. */
  id: string;
  /** Which raise of that id this is: Dismiss remembers both (`dismissKey`). */
  raised?: string;
  title: string;
  text: string;
  /** Things that were done, one line each, with their own buttons (an Undo). No notice has any. */
  items?: { id: string; text: string; actions?: PhoneAlertAction[] }[];
  /** The card's own buttons (Approve, Pause), under its text. No notice has any. */
  actions?: PhoneAlertAction[];
  /** For a kind whose Dismiss must tell the host: replaces hiding it on this phone. */
  dismiss?: PhoneAlertAction;
};

/** One button. `id` is unique in its list; the message it returns shows under it, done or not. */
export type PhoneAlertAction = { id: string; label: string; run: () => Promise<{ ok: boolean; message: string }> };

/** The same wording as the Mac (NeedsYouCloudNotices.tsx), which is where the limits are. */
export function phoneNoticeAlerts(notices: readonly CloudNotice[]): PhoneCloudAlert[] {
  return notices.map((n) => ({
    id: n.askId,
    ...(n.raised ? { raised: n.raised } : {}),
    title: n.title,
    text: /^(?:spend|budget|cap)-/.test(n.askId)
      ? 'From your cloud host. On your Mac, Settings → Cloud shows the limits, set in ~/.sideboard/cloud/stack.toml.'
      : 'From your cloud host.',
  }));
}

/**
 * What Dismiss remembers: this raise of the card, so the same id raised again
 * shows, also when the app was closed all along. A host too old to say which
 * raise it is leaves the id alone.
 */
export const dismissKey = (alert: Pick<PhoneCloudAlert, 'id' | 'raised'>): string => (alert.raised ? `${alert.id}@${alert.raised}` : alert.id);

const KEY = 'sideboard.cloud.dismissedNotices';

export type DismissedAlerts = ReturnType<typeof dismissedAlertStore>;

/**
 * What this phone dismissed (`dismissKey`s). The host keeps the card, so this
 * is only what the phone hides. A key the host no longer lists is forgotten, so
 * the list does not grow. Without storage it lasts as long as the app.
 */
export function dismissedAlertStore(storage?: { getItem(key: string): Promise<string | null>; setItem(key: string, value: string): Promise<void> }) {
  let ids: string[] = [];
  let loading: Promise<void> | null = null;

  const save = (next: string[]) => {
    ids = next;
    void storage?.setItem(KEY, JSON.stringify(ids)).catch(() => undefined);
  };

  return {
    /** Never rejects: a list that cannot be read hides nothing, and the next call reads again. */
    load(): Promise<void> {
      loading ??= (storage?.getItem(KEY) ?? Promise.resolve(null)).then(
        (raw) => {
          try {
            const saved = JSON.parse(raw ?? '[]') as unknown;
            if (Array.isArray(saved)) ids = [...new Set([...saved.filter((id): id is string => typeof id === 'string'), ...ids])];
          } catch {
            // Unparseable: shown again, and the next Dismiss saves over it.
          }
        },
        () => {
          loading = null;
        },
      );
      return loading;
    },
    has: (id: string): boolean => ids.includes(id),
    add(id: string): void {
      if (!ids.includes(id)) save([...ids, id]);
    },
    /** Forget what the host no longer lists. */
    keep(live: ReadonlySet<string>): void {
      if (ids.some((id) => !live.has(id))) save(ids.filter((id) => live.has(id)));
    },
  };
}

const openedListeners = new Set<() => void>();

/** A cloud push was tapped: a list already on screen goes back to Needs you. */
export function cloudPushOpened(): void {
  for (const listener of openedListeners) listener();
}

export function onCloudPushOpened(listener: () => void): () => void {
  openedListeners.add(listener);
  return () => void openedListeners.delete(listener);
}
