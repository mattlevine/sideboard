import { copyWorking } from '../../packages/core/src/cloud/cloud-copies';
import { visibleRows, type CloudRow } from '../../packages/core/src/cloud/workspace-rows';
import type { PhoneMirrorView } from './phone-cloud-mirror';

/**
 * What the phone says about its cloud host (docs/system/self-hosted-cloud.md
 * §25.7, C8): the saved list, the notices and the enrolment offer. No React
 * Native here, so core's tests run it.
 */

/**
 * Why the phone is not simply "on your cloud host". `key-changed` keeps the
 * saved list and the pin. The other three delete the saved list; they are
 * `unproven` while only the relay has said so.
 */
export type PhoneCloudNotice = 'key-changed' | 'removed' | 'locked' | 'gone';

/** The notices that say this phone is no longer on the cloud host. */
export function offCloud(notice: PhoneCloudNotice | null): boolean {
  return notice === 'removed' || notice === 'locked' || notice === 'gone';
}

/** Off the cloud, on more than the relay's word: nothing reconnects, and adding the phone starts over. */
export function offForGood(view: { notice: PhoneCloudNotice | null; unproven?: boolean }): boolean {
  return offCloud(view.notice) && !view.unproven;
}

export const PHONE_CLOUD_NOTICE_TEXT: Record<PhoneCloudNotice, string> = {
  'key-changed':
    'Your cloud host’s key changed, so this phone did not connect. If you set your cloud up again, add this phone again. If you did not, check Settings → Cloud on your Mac first.',
  removed: 'This phone was removed from your cloud host. Its saved list was deleted.',
  locked: 'Your cloud was locked. This phone deleted its saved list.',
  gone: 'Your cloud host is no longer on your account. This phone deleted its saved list. If you locked it from your Mac, this is expected.',
};

const UNPROVEN_TEXT: Record<Exclude<PhoneCloudNotice, 'key-changed'>, string> = {
  removed: 'The relay says this phone was removed from your cloud host. It deleted its saved list and is checking with the host.',
  locked: 'The relay says your cloud was locked. This phone deleted its saved list and is checking with the host.',
  gone: 'The relay says your cloud host is no longer on your account. This phone deleted its saved list and is still checking. If you locked it from your Mac, this is expected.',
};

/** What to show for the notice: softer while it is only the relay's word. */
export function phoneCloudNoticeText(view: { notice: PhoneCloudNotice; unproven?: boolean }): string {
  return view.unproven && view.notice !== 'key-changed' ? UNPROVEN_TEXT[view.notice] : PHONE_CLOUD_NOTICE_TEXT[view.notice];
}

export type PhoneCloudWorkspace = { id: string; title: string; meta: string };

function rowMeta(row: CloudRow): string {
  const chats = Object.values(row.chats).filter((c) => !c.archived);
  if (Object.values(row.asks).some((a) => !a.resolvedBy)) return 'Waiting on you';
  if (chats.some((c) => copyWorking(row, c.chatId))) return 'Working';
  if (row.lifecycle === 'archiving') return 'Archiving';
  if (row.machine === 'failed' || chats.some((c) => c.turn?.state === 'failed')) return 'Failed';
  return ''; // whether its machine is up says nothing about the work
}

/** The saved rows as the phone lists them, newest first. */
export function phoneCloudWorkspaces(rows: Record<string, CloudRow>): PhoneCloudWorkspace[] {
  // One whose work went back to a Mac is a stopped copy: the chats are the Mac's, and it takes no message.
  return visibleRows(rows)
    .filter((row) => !row.returned || row.kept)
    .sort((a, b) => b.updatedAt - a.updatedAt || a.workspaceId.localeCompare(b.workspaceId))
    .map((row) => ({ id: row.workspaceId, title: row.title || row.workspaceId, meta: rowMeta(row) }));
}

export type PhoneCloudPlaceChat = { id: string; title: string; preview: string; running: boolean; updatedAt: number };

/** What the list needs of a cloud workspace beside its row: its repo, and its open chats. */
/** `kept`: a copy of a Mac workspace kept to finish what stopped there (F11): listed though its chats are the Mac's. */
export type PhoneCloudPlace = { repo?: string; chatIds: string[]; chats?: PhoneCloudPlaceChat[]; kept?: boolean; /** Its work went back to a Mac: not listed. */ returned?: true; /** An orchestration chat: listed under Orchestration, in no project (§26.6). */ orchestration?: true };

export function phoneCloudPlaces(rows: Record<string, CloudRow>): Record<string, PhoneCloudPlace> {
  return Object.fromEntries(
    visibleRows(rows).map((row) => {
      const open = Object.values(row.chats).filter((c) => !c.archived);
      const chats = open.map((c) => {
        const waits = Object.values(row.asks).some((a) => a.chatId === c.chatId && !a.resolvedBy);
        const running = copyWorking(row, c.chatId);
        const preview = waits ? 'Waiting on you' : running ? 'Working' : c.turn?.state === 'failed' ? 'Failed' : 'Tap to open';
        return { id: c.chatId, title: c.title || row.title || 'Chat', preview, running, updatedAt: row.updatedAt };
      });
      // A chat whose first message never reached the workspace (C11) is listed, so it can be opened and told.
      for (const u of Object.values(row.unsent ?? {})) {
        if (!row.chats[u.chatId]) chats.push({ id: u.chatId, title: u.title || 'Chat', preview: 'Not sent', running: false, updatedAt: row.updatedAt });
      }
      return [row.workspaceId, { ...(row.repo ? { repo: row.repo } : {}), chatIds: chats.map((c) => c.id), chats, ...(row.kept ? { kept: true } : {}), ...(row.returned ? { returned: true as const } : {}), ...(row.kind === 'orchestration' ? { orchestration: true as const } : {}) }];
    }),
  );
}

/** How old something is: the time, with the day when it is not today. */
export function phoneAsOf(ms: number, now = Date.now()): string {
  const given = new Date(ms);
  const at = Number.isNaN(given.getTime()) ? new Date(0) : given;
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return at.toDateString() === new Date(now).toDateString() ? time : `${at.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

/** Under the cloud host's name: connected, or how old the saved list is. */
export function phoneCloudStatusText(view: { connected: boolean; syncedAt: number | null }, now = Date.now()): string {
  if (view.connected) return 'Online';
  if (view.syncedAt === null) return 'Not connected';
  return `Not connected. Saved list from ${phoneAsOf(view.syncedAt, now)}.`;
}

export type PhoneCloudOffer = { text: string; action: string | null; dismissable: boolean; cancelable?: boolean };

export const PHONE_CLOUD_OFFER_TEXT = 'Add this phone now, while your Mac is on. It can then show your chats and start work with the Mac off.';
export const PHONE_CLOUD_PENDING_TEXT = 'Adding this phone. If nothing happens, open the Mac that set up your cloud.';

/**
 * The enrolment offer, on a screen where a Mac is connected (§25.7: "Enrolment
 * ahead of time"). Null when there is nothing to offer or say.
 */
export function phoneCloudOffer(
  hosts: { deviceId: string; ownerBound: boolean }[],
  view: { deviceId: string | null; notice: PhoneCloudNotice | null; unproven?: boolean; enrollPending: boolean; offerDismissed: string | null },
): PhoneCloudOffer | null {
  if (view.enrollPending) return { text: PHONE_CLOUD_PENDING_TEXT, action: null, dismissable: false, cancelable: true };
  if (view.notice === 'key-changed') return { text: PHONE_CLOUD_NOTICE_TEXT['key-changed'], action: 'Add this phone again', dismissable: false };
  const ready = hosts.filter((h) => h.ownerBound);
  if (!view.notice && view.deviceId && ready.some((h) => h.deviceId === view.deviceId)) return null;
  const host = ready[0];
  if (!host || view.offerDismissed === host.deviceId) return null;
  if (view.notice) return { text: phoneCloudNoticeText({ notice: view.notice, unproven: view.unproven }), action: 'Add this phone again', dismissable: true };
  return { text: PHONE_CLOUD_OFFER_TEXT, action: 'Add this phone', dismissable: true };
}

export type PhoneCloudSectionRow = {
  deviceId: string;
  deviceLabel: string;
  online: boolean;
  ownerBound: boolean;
  /** This phone is on this host: its saved list shows under it. */
  enrolled: boolean;
  /** Offer "Lock my cloud". */
  lockable: boolean;
  /** Offer "Add this phone". */
  canAdd: boolean;
};

/**
 * The cloud hosts "Choose a desktop" shows: the relay's, and the saved one when
 * the relay did not answer or does not list it. Once anyone has said the phone
 * is off it, the relay included, only a host the relay still lists is shown: a
 * forgotten host has nothing left to lock.
 */
export function phoneCloudSectionRows(
  hosts: { deviceId: string; deviceLabel: string; online: boolean; ownerBound: boolean }[] | null,
  view: { deviceId: string | null; hostLabel: string; notice: PhoneCloudNotice | null; unproven?: boolean; enrollPending: boolean },
): PhoneCloudSectionRow[] {
  const saved = view.deviceId && !offCloud(view.notice) && !hosts?.some((r) => r.deviceId === view.deviceId);
  const rows = [...(hosts ?? []), ...(saved ? [{ deviceId: view.deviceId!, deviceLabel: view.hostLabel, online: false, ownerBound: true }] : [])];
  const enrolledId = offForGood(view) ? null : view.deviceId;
  return rows.map((row) => {
    const enrolled = row.deviceId === enrolledId;
    // After a changed key the phone is added again, the same way it was the first time.
    const canAdd = row.ownerBound && (!enrolled || view.notice === 'key-changed') && !view.enrollPending;
    return { ...row, enrolled, lockable: row.ownerBound && enrolled, canAdd };
  });
}

/** What the screens read from phone-cloud-core.ts. */
export type PhoneCloudView = {
  deviceId: string | null;
  hostLabel: string;
  notice: PhoneCloudNotice | null;
  /** The notice is only the relay's word, and this phone is still checking. */
  unproven: boolean;
  enrollPending: boolean;
  offerDismissed: string | null;
  /** A session is open with a host that is online. */
  connected: boolean;
  /** The last time this phone was in step with its host. */
  syncedAt: number | null;
  workspaces: PhoneCloudWorkspace[];
  /** Each cloud workspace's repo and open chats, for the one list (C9). */
  places: Record<string, PhoneCloudPlace>;
  /** The Mac's workspaces and chats, from the host's copy (F12). */
  mirror: PhoneMirrorView;
  /** Sends saved and not yet confirmed (C10): an open chat reads them again when this changes. */
  pending: number;
  /** Why the last try to reach the cloud host failed; absent once one worked. */
  blocked?: string;
};
