/**
 * Which paired Mac deployed each cloud host, as this phone has learned it
 * (docs/system/self-hosted-cloud.md §25.7): the host's device id to the Mac's.
 * Saved, so the host still shows under its Mac with that Mac off. Two ids and
 * nothing else, so it outlives the saved list. No React Native here.
 */

export type PhoneCloudOwners = Record<string, string>;

const KEY = 'sideboard.cloud-owners';

export function phoneCloudOwnerStore(storage: { getItem(key: string): Promise<string | null>; setItem(key: string, value: string): Promise<void> }) {
  let owners: PhoneCloudOwners = {};
  let loading: Promise<void> | null = null;
  const listeners = new Set<() => void>();

  function hydrate(): Promise<void> {
    loading ??= storage.getItem(KEY).then(
      (raw) => {
        try {
          owners = { ...(raw ? (JSON.parse(raw) as PhoneCloudOwners) : {}), ...owners };
        } catch {
          // Unparseable: learned again from the Mac.
        }
        for (const listener of listeners) listener();
      },
      () => {
        loading = null;
      },
    );
    return loading;
  }

  return {
    hydrate,
    all: (): PhoneCloudOwners => owners,
    /** Only what a Mac said itself: a Mac matched by name could be a namesake, so it is never saved. */
    async learn(hostId: string, macId: string): Promise<void> {
      await hydrate();
      if (owners[hostId] === macId) return;
      owners = { ...owners, [hostId]: macId };
      for (const listener of listeners) listener();
      await storage.setItem(KEY, JSON.stringify(owners)).catch(() => undefined);
    },
    onChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
