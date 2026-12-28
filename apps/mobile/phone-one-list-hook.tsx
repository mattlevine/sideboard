import { useEffect, useMemo, useState } from 'react';
import type { PhoneProject } from './phone-agents';
import { onPhoneCloudChange, phoneCloudOwners, phoneCloudView, sawPhoneCloudLive, sawPhoneCloudProjects, sawPhoneCloudRetired } from './phone-cloud';
import type { PhoneChatRef } from './phone-cloud-chat';
import { PhoneCloudChat } from './phone-cloud-mirror-view';
import { offForGood } from './phone-cloud-view';
import { isMirrorSource, listedChatIds, mergePhoneList, phoneAdd, phoneCloudOrchestration, phoneHandsOver, phoneLeadRef, phoneStillStarting, type ListWorktree, type PhoneLiveFrom } from './phone-one-list';

/**
 * The one list for the app (phone-one-list.ts, C9): which live list is current,
 * the merge with the cloud host's view, and a chat opened from the cloud (C10). On no
 * cloud host the Mac's projects pass through unchanged.
 */
export function usePhoneOneList({ projects, desktops, activeId, relayUrl, onMoved }: {
  projects: PhoneProject[];
  desktops: { deviceId: string; deviceLabel: string; online: boolean | null; sessionToken: string }[];
  activeId: string | null;
  relayUrl: string;
  /** A chat open on a cloud copy is now its Mac's own: open its live view. */
  onMoved: (chatId: string) => void;
}) {
  const [view, setView] = useState(phoneCloudView);
  /** Where `projects` came from. Cleared when that Mac goes off: its live list is over. */
  const [from, setFrom] = useState<PhoneLiveFrom | null>(null);
  const [open, setOpen] = useState<PhoneChatRef | null>(null);
  useEffect(() => {
    setView(phoneCloudView());
    return onPhoneCloudChange(() => setView(phoneCloudView()));
  }, []);

  // The Mac names the host it approved: "Choose a desktop" shows that host under it, with the Mac off too.
  useEffect(() => {
    if (from?.cloudHost && from.deviceId) void phoneCloudOwners.learn(from.cloudHost, from.deviceId);
  }, [from?.cloudHost, from?.deviceId]);

  const host = offForGood(view) ? null : view.deviceId;
  const mac = desktops.find((row) => row.deviceId === activeId);
  const connected = from !== null && mac !== undefined && from.deviceId === activeId && mac.online !== false;
  const live = () => ({ projects, cloudHost: from!.cloudHost, mac: mac!.deviceLabel, staleSince: from!.staleSince });
  const merged = useMemo<PhoneProject[]>(() => {
    if (!host) return projects;
    return mergePhoneList({ live: connected ? live() : null, host, connected: view.connected, syncedAt: view.syncedAt, mirror: view.mirror, cloud: view.workspaces, places: view.places }) as PhoneProject[];
  }, [host, connected, from, projects, view, mac?.deviceLabel]);

  useEffect(() => {
    if (!host || !connected || !isMirrorSource(live(), host, view.mirror.rows)) return;
    sawPhoneCloudLive(listedChatIds(projects), from!.at, listedChatIds(projects.filter((p) => p.kept)));
    sawPhoneCloudProjects(projects);
    sawPhoneCloudRetired(from!.cloudRetired ?? []);
  }, [host, connected, from, projects, view.mirror.rows]);

  const shown = open && phoneLeadRef(open, view);
  // Asked by the sheet, which holds what is typed in it.
  const handOver = (typed: { draft: string; busy: boolean; plan: boolean }) => {
    if (!shown || !host || !phoneHandsOver(shown, connected ? live() : null, host, view.mirror.rows, typed)) return;
    setOpen(null);
    onMoved(shown.chatId);
  };
  const offline = host !== null && !connected;
  const orchestration = host ? phoneCloudOrchestration({ connected: view.connected, notSent: view.mirror.notSent, cloud: view.workspaces, places: view.places, cloudRetired: view.mirror.cloudRetired }) : [];

  return {
    projects: merged,
    /** On a cloud host with no Mac connected. */
    offline,
    /** New orchestration with no Mac connected (`phoneAdd`); undefined asks the Mac. */
    orchestrationAway: offline ? phoneAdd(view.mirror.orchestration === true, view.connected, view.mirror.macOnline) : undefined,
    /** What the list shows of the cloud beside the projects. */
    cloud: {
      orchestration,
      starting: host ? phoneStillStarting(view.mirror.starting, view.places).filter((c) => c.kind === 'orchestration') : [],
      blocked: view.blocked,
      oldHost: host !== null && view.mirror.oldHost === true,
      openKept: (chatId: string) => {
        const chat = merged.flatMap((p) => p.worktrees as ListWorktree[]).flatMap((w) => w.chats).find((c) => c.id === chatId);
        if (chat?.keptCopy) setOpen({ kind: 'cloud', workspaceId: chat.keptCopy, chatId, title: chat.title });
      },
    },
    /** A Mac's live list arrived (`phoneLiveFrom`: sealed ones only). */
    saw: setFrom,
    /** The link to the relay dropped: what the Mac last said may no longer be so. */
    dropped: () => setFrom((now) => now && { ...now, staleSince: now.staleSince ?? Date.now() }),
    lost: () => setFrom(null),
    /** Open a mirrored or cloud chat; false for a chat the connected Mac has and the cloud does not. */
    open: (chatId: string): boolean => {
      const rows: ListWorktree[] = host ? merged.flatMap((p) => p.worktrees as ListWorktree[]).filter((w) => w.readOnly || w.chats.some((c) => c.id === chatId && c.cloud)) : [];
      const row = rows.find((w) => w.chats.some((c) => c.id === chatId));
      const chat = row?.chats.find((c) => c.id === chatId) ?? orchestration.find((c) => c.id === chatId);
      const cloud = chat?.cloud ?? row?.cloud;
      if (chat) setOpen(cloud ? { kind: 'cloud', workspaceId: cloud, chatId, title: chat.title } : { kind: 'mac', chatId, title: chat.title });
      return chat !== undefined;
    },
    modal: shown ? (
      <PhoneCloudChat key={shown.chatId} chat={shown} relayUrl={relayUrl} sessionTokens={desktops.map((d) => d.sessionToken)} view={view} onClose={() => setOpen(null)} handOver={handOver} />
    ) : null,
  };
}
