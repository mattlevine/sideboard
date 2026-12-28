import { SIGN_IN_LABELS, SIGN_IN_SERVICES, signInItemId } from '../../packages/core/src/cloud/sign-in';
import type { PhoneCloudNotice, PhoneCloudSectionRow } from './phone-cloud-view';

/**
 * The cloud host on "Choose a desktop" as part of the Mac that deployed it
 * (docs/system/self-hosted-cloud.md §25.7): it stands in for that Mac, so it
 * gets no desktop row of its own. No React Native here, so core's tests run it.
 */

type Desktop = { deviceId: string; deviceLabel: string };

export type PhoneCloudOwner<D> = {
  /** The paired Mac that deployed the host, or null when this phone cannot tell. */
  mac: D | null;
  /** That Mac's name when it is known and no paired Mac can be matched to it. */
  name: string | null;
};

/**
 * `owners`: what a Mac said on its own sealed sidebar (`cloudHost`, sent only
 * by the Mac whose approval the host holds). Until one has, the host's copy of
 * the Mac's chats names the Mac that writes it, and only that Mac: shown when
 * exactly one paired Mac has that name, and never saved (the deploying Mac may
 * not be paired here, and have a namesake that is). The relay says neither.
 */
export function phoneCloudOwner<D extends Desktop>(
  hostId: string,
  desktops: D[],
  owners: Record<string, string>,
  view: { deviceId: string | null; mirrorMacs: (string | undefined)[] },
): PhoneCloudOwner<D> {
  const known = desktops.find((d) => d.deviceId === owners[hostId]);
  if (known) return { mac: known, name: null };
  const names = [...new Set(view.deviceId === hostId ? view.mirrorMacs.filter((n): n is string => Boolean(n)) : [])];
  const name = names.length === 1 ? names[0]! : null;
  // A Mac that said it deployed it, and is no longer paired, is not swapped for a namesake.
  const named = name && !owners[hostId] ? desktops.filter((d) => d.deviceLabel === name) : [];
  return named.length === 1 ? { mac: named[0]!, name: null } : { mac: null, name };
}

export type PhoneCloudHost = {
  deviceId: string;
  label: string;
  /** Null when only a notice is left of it: locked, removed or gone. */
  row: PhoneCloudSectionRow | null;
  /** The phone's notice, when it is about this host. */
  notice: PhoneCloudNotice | null;
};

/** The hosts to show: the relay's and the saved one, and one this phone was on that now has only a notice. */
export function phoneCloudHostEntries(rows: PhoneCloudSectionRow[], view: { deviceId: string | null; hostLabel: string; notice: PhoneCloudNotice | null }): PhoneCloudHost[] {
  const entries = rows.map((row) => ({ deviceId: row.deviceId, label: row.deviceLabel || 'Cloud', row, notice: row.deviceId === view.deviceId ? view.notice : null }));
  if (!view.deviceId || !view.notice || rows.some((r) => r.deviceId === view.deviceId)) return entries;
  return [...entries, { deviceId: view.deviceId, label: view.hostLabel || 'Cloud', row: null, notice: view.notice }];
}

const NOTICE_STATUS: Record<PhoneCloudNotice, string> = {
  locked: 'cloud locked',
  removed: 'removed from your cloud',
  gone: 'cloud no longer on your account',
  'key-changed': 'cloud key changed',
};

/**
 * The Mac row's status with its cloud host, and whether its dot is green. Null:
 * the Mac's own status says it (still checking, pair again, or no host).
 */
export function phoneMacCloudStatus(
  mac: { online: boolean | null; expired: boolean },
  host: PhoneCloudHost,
  view: {
    connected: boolean;
    /** The relay has been asked at least once. */
    looked: boolean;
    /** The cloud has a workspace running or waiting. */
    running: boolean;
  },
): { text: string; on: boolean } | null {
  if (mac.expired || mac.online === null) return null;
  const up = mac.online;
  const say = (cloud: string) => ({ text: `${up ? 'Online' : 'Offline'} · ${cloud}`, on: up });
  if (host.notice) return say(NOTICE_STATUS[host.notice]);
  const row = host.row;
  if (!row) return null;
  if (!row.ownerBound) return say('cloud waiting for approval');
  if (!row.enrolled) return say(row.online ? 'cloud online, this phone not added' : 'cloud not reachable');
  if (!view.connected) return say(view.looked ? 'cloud not reachable' : 'checking your cloud…');
  if (up) return { text: 'Online · cloud ready', on: true };
  return { text: view.running ? 'Asleep · running in your cloud' : 'Offline · cloud online', on: true };
}

/** Whether something in the cloud is running or waits, from the saved workspace rows. */
export function phoneCloudRunning(workspaces: { meta: string }[]): boolean {
  return workspaces.some((w) => ['Working', 'Running', 'Waiting on you'].includes(w.meta));
}

/** A secret the cloud holds, by what it is: a sign-in is not named after its environment variable. */
export function phoneCloudSecretLabel(secret: { id: string; name: string }): string {
  const service = SIGN_IN_SERVICES.find((s) => signInItemId(s) === secret.id);
  return service ? `${SIGN_IN_LABELS[service]} sign-in` : secret.name;
}

/** What a phone waiting to be added says: which Mac to open. */
export function phoneCloudPendingText(owner: PhoneCloudOwner<Desktop>): string {
  if (owner.mac) return `Open ${owner.mac.deviceLabel} on this phone to finish adding it.`;
  return `Open ${owner.name ?? 'the Mac that deployed it'} to finish adding this phone.`;
}

/** Under a host that no paired Mac can be matched to: which Mac deployed it. */
export function phoneCloudDeployedText(name: string | null): string {
  return name ? `Deployed from ${name}.` : 'This phone can’t tell which Mac deployed it. Open that Mac here once.';
}
