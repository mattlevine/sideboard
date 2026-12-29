import { copyKey } from '../../packages/core/src/cloud/cloud-copies';
import type { MirrorChatEntry, MirrorProject, MirrorRow } from '../../packages/core/src/cloud/mirror-wire';
import type { PhoneMacProject } from './phone-cloud-mirror';
import type { PhoneNewChat } from './phone-cloud-new';
import { phoneAsOf, type PhoneCloudPlace, type PhoneCloudPlaceChat, type PhoneCloudWorkspace } from './phone-cloud-view';
import type { PhoneChatRef } from './phone-cloud-chat';

/**
 * The phone's one list (docs/system/self-hosted-cloud.md §25.7, C9): the
 * connected Mac's live projects, the cloud host's copy of the Mac's chats, and
 * the cloud workspaces, keyed by workspace and chat id. Live data wins; with
 * the Mac off the copy shows, saying how old it is. No React Native here, so
 * core's tests run it.
 */

/**
 * `cloud`: the cloud has this chat's work, so it is read and written in that cloud workspace.
 * `keptCopy`: the cloud also keeps a copy to finish what stopped there, opened by its own action on this row.
 */
export type ListChat = { id: string; title: string; status: string; preview: string; updatedAt: string; agent?: string; cloud?: string; keptCopy?: string };

export type ListWorktree = {
  id?: string;
  label: string;
  chats: ListChat[];
  tags?: string[];
  blockedBy?: string[];
  /** Which side leads, and how old the row is when it is a copy. Absent with no cloud host. */
  where?: string;
  /** Not from the connected Mac: nothing on the row acts on it. Its chats open (C10). */
  readOnly?: boolean;
  /** A cloud workspace: its id, which its chats are sent to. */
  cloud?: string;
};

/**
 * `path` is empty when no connected Mac has the project. `repo` is GitHub
 * `owner/name`; `kept`: Keep on this Mac.
 */
export type ListProject<W extends ListWorktree = ListWorktree> = {
  id?: string;
  name: string;
  path: string;
  repo?: string;
  kept?: boolean;
  worktrees: W[];
  /**
   * For a project no connected Mac has, what New workspace does (`phoneAdd`).
   * Absent with the Mac's live row, which asks the Mac, and for a project only
   * the cloud has, which nothing can be made in.
   */
  add?: PhoneAdd;
  /** Asked for with the Mac off and not started yet. */
  starting?: PhoneNewChat[];
};

/**
 * `away`: the Mac is off and the project syncs, so it starts without the Mac.
 * `mac-on`: the Mac is on but this phone is not connected to it. `needs-mac`:
 * the project does not sync.
 */
export type PhoneAdd = 'away' | 'mac-on' | 'needs-mac';

/**
 * The Mac leads: the cloud makes something only while the Mac is off. The host
 * says whether it is on; out of its reach that is not known, and the request is
 * saved and sent when the host answers.
 */
export function phoneAdd(synced: boolean, connected: boolean, macOnline: boolean): PhoneAdd {
  if (!synced) return 'needs-mac';
  return connected && macOnline ? 'mac-on' : 'away';
}

/**
 * The connected Mac's list; `cloudHost` is the host it leads (an older Mac does
 * not say), `mac` its name. `staleSince`: when the phone lost its link to it.
 */
export type LiveList<P> = { projects: P[]; cloudHost: string | null; mac: string; staleSince?: number };

/** Where a live list came from, and when. */
export type PhoneLiveFrom = { deviceId: string | null; cloudHost: string | null; at: number; staleSince?: number; /** Cloud copies with no entry of their own (`workspaceId/chatId`). */ cloudRetired?: string[] };

/**
 * A sidebar is the Mac's only when it came out of the E2E session, which the
 * Mac always uses. The relay can write anything else: rows that would show as
 * live, or a `cloudHost` that would mark saved chats gone. Null: apply nothing.
 */
export function phoneLiveFrom(control: { cloudHost?: unknown; cloudRetired?: unknown }, sealed: boolean, deviceId: string | null, at: number): PhoneLiveFrom | null {
  if (!sealed) return null;
  const cloudRetired = Array.isArray(control.cloudRetired) ? control.cloudRetired.filter((k): k is string => typeof k === 'string') : [];
  return { deviceId, cloudHost: typeof control.cloudHost === 'string' ? control.cloudHost : null, at, ...(cloudRetired.length ? { cloudRetired } : {}) };
}

/**
 * What `host_offline` does beyond saying so. On Choose a desktop, `token` is the
 * Mac the person (or a tapped notification) chose: the list opens for it and
 * goes on trying it. The relay can still have the phone on a Mac it has left,
 * with no token: opening the list then would leave nothing to reconnect.
 * `ignore`: the desktops are being listed and no list is to open.
 */
export function phoneHostOffline(input: {
  screen: string;
  token: string | null;
  checkingHosts: boolean;
  desktops: { deviceId: string; sessionToken: string }[];
  /** This phone is on a cloud host. */
  enrolled: boolean;
}): 'ignore' | { list: string } | null {
  if (input.screen !== 'desktops') return null;
  const mac = input.token ? input.desktops.find((row) => row.sessionToken === input.token) : undefined;
  if (mac && input.enrolled) return { list: mac.deviceId };
  return input.checkingHosts ? 'ignore' : null;
}

export function listedChatIds(projects: ListProject[]): string[] {
  return projects.flatMap((p) => p.worktrees.flatMap((w) => w.chats.map((c) => c.id)));
}

/** Whether the connected Mac is the one the host's copy came from, so the copy adds nothing to its live list. */
export function isMirrorSource(live: LiveList<ListProject>, host: string, rows: MirrorRow[]): boolean {
  if (live.cloudHost === host) return true;
  const mirrored = new Set(rows.flatMap((r) => r.chats.map((c) => c.chatId)));
  return listedChatIds(live.projects).some((id) => mirrored.has(id));
}

const NOT_SENT = 'Message not sent';

/** A mirrored chat as a list row. With the Mac off nothing of it is running: what it was doing is past. */
function mirrorChat(chat: MirrorChatEntry, current: boolean, notSent: boolean): ListChat {
  const running = chat.status === 'running' || chat.status === 'queued';
  const meta = chat.waits
    ? current ? 'Waiting on you' : 'Was waiting on you'
    : running
      ? current ? 'Working' : 'Was working'
      : chat.status === 'error' || chat.status === 'broken' ? 'Error' : 'Tap to read';
  // A time out of range would throw, and a saved list would then throw at every launch.
  const at = new Date(chat.updatedAt);
  return { id: chat.chatId, title: chat.title || 'Untitled', agent: chat.agent, updatedAt: (Number.isNaN(at.getTime()) ? new Date(0) : at).toISOString(), status: current ? chat.status : 'idle', preview: notSent ? NOT_SENT : meta };
}

/** A project only the cloud has: the repo's name, or owner/name when another project has that name. */
function cloudProjectName(repo: string | undefined, projects: ListProject[]): string {
  const name = repo?.split('/').pop() || 'Cloud';
  return repo && projects.some((p) => p.name.toLowerCase() === name.toLowerCase()) ? repo : name;
}

export function mergePhoneList<P extends ListProject>(input: {
  live: LiveList<P> | null;
  /** The cloud host this phone is on. */
  host: string;
  /** The session with that host is open. */
  connected: boolean;
  /** When the cloud workspace rows were last caught up. */
  syncedAt: number | null;
  mirror: { rows: MirrorRow[]; macOnline?: boolean; gone?: Record<string, number>; notSent?: string[]; projects?: MirrorProject[]; macProjects?: PhoneMacProject[]; starting?: PhoneNewChat[]; cloudRetired?: string[] };
  cloud: PhoneCloudWorkspace[];
  places: Record<string, PhoneCloudPlace>;
  now?: number;
}): (P | ListProject)[] {
  const { live, host, connected, mirror, now = Date.now() } = input;
  const out: ListProject[] = [];
  const byId = new Map<string, ListProject>();
  const add = (project: ListProject) => {
    out.push(project);
    if (project.id) byId.set(project.id, project);
    return project;
  };
  const listed = new Set<string>();
  const unsent = new Set(mirror.notSent);
  // A chat is one row, the Mac's, live or saved; the cloud's copy of it only says what the cloud is doing.
  const leadTarget = new Map(mirror.rows.flatMap((r) => (r.leader === 'cloud' && r.target ? r.chats.map((c) => [c.chatId, r.target!] as const) : [])));
  const hidden = phoneHiddenCopy(mirror.cloudRetired, leadTarget);
  const copies = new Map<string, { workspaceId: string; chat: PhoneCloudPlaceChat; kept: boolean }[]>();
  for (const { id } of input.cloud) {
    const place = input.places[id];
    for (const chat of place?.chats ?? []) {
      if (!hidden(id, chat, place!.kept === true)) copies.set(chat.id, [...(copies.get(chat.id) ?? []), { workspaceId: id, chat, kept: place!.kept === true }]);
    }
  }
  const withCloud = (row: ListChat): ListChat => {
    const target = leadTarget.get(row.id);
    const all = copies.get(row.id) ?? [];
    const copy = all.find((c) => c.workspaceId === target) ?? all.find((c) => cloudState(c.chat));
    const state = copy ? cloudState(copy.chat) : null;
    // Opened there when the cloud leads it, or a kept copy is busy with it.
    const there = copy && (copy.workspaceId === target || (copy.kept && state)) ? copy.workspaceId : undefined;
    const kept = all.find((c) => c.kept && c.workspaceId !== there)?.workspaceId;
    const base = kept ? { ...row, keptCopy: kept } : row;
    if (!copy) return base;
    return {
      ...base,
      ...(there ? { cloud: there } : {}),
      ...(state ? { preview: unsent.has(row.id) ? NOT_SENT : `Cloud · ${state}`, status: connected && copy.chat.running ? 'running' : row.status } : {}),
    };
  };
  // With the link to the Mac lost, its rows are what it last said, not what is so now.
  const liveWhere = live?.staleSince === undefined ? live?.mac : `${live.mac} · not connected, as of ${phoneAsOf(live.staleSince, now)}`;
  for (const project of live?.projects ?? []) {
    for (const id of listedChatIds([project])) listed.add(id);
    add({ ...project, worktrees: project.worktrees.map((w) => ({ ...w, chats: w.chats.map(withCloud), where: liveWhere })) });
  }

  if (!live || !isMirrorSource(live, host, mirror.rows)) {
    const offer = (project: ListProject, synced: boolean) => (project.add = phoneAdd(synced, connected, mirror.macOnline === true));
    // Every project that syncs, with a chat or not; then those only the Mac's own list named.
    for (const p of mirror.projects ?? []) {
      if (!byId.has(p.id)) offer(add({ id: p.id, name: p.name, path: '', repo: p.repo, worktrees: [] }), true);
    }
    (mirror.macProjects ?? []).forEach((p, i) => {
      // A kept project has its name only, so its row is keyed by its place in the saved list.
      if (!p.id || !byId.has(p.id)) offer(add({ id: p.id ?? `kept:${i}:${p.name}`, name: p.name, path: '', worktrees: [] }), false);
    });
    for (const row of mirror.rows) {
      // Gone: the Mac's live list stopped naming it after this copy was made (archived, deleted).
      const chats = row.chats.filter((c) => !listed.has(c.chatId) && !((mirror.gone?.[c.chatId] ?? -1) >= row.syncedAt));
      if (chats.length === 0) continue;
      for (const c of chats) listed.add(c.chatId);
      const at = phoneAsOf(row.syncedAt, now);
      const mac = row.mac || 'Your Mac';
      const macWhere = !connected ? `${mac} · saved, as of ${at}` : row.macOnline ? `${mac} · as of ${at}` : `${mac} · offline, as of ${at}`;
      // A workspace the cloud took over is not the Mac's, whatever the copy's chats say of the Mac.
      const leads = row.leader === 'cloud' ? `Your cloud · ${connected ? '' : 'saved, '}as of ${at}` : macWhere;
      // Why the cloud is not continuing it, when it has said (a sign-in, no room). With only no room, it will.
      const held = row.leader === 'cloud' ? 'not running yet' : row.queued ? 'queued for your cloud' : 'your cloud can’t continue it';
      const where = row.why ? `${leads} · ${held}: ${row.why}` : leads;
      const project = byId.get(row.projectId) ?? add({ id: row.projectId, name: row.project, path: '', ...(row.repo ? { repo: row.repo } : {}), worktrees: [] });
      project.worktrees.push({ id: row.id, label: row.title || 'Untitled', where, readOnly: true, chats: chats.map((c) => withCloud(mirrorChat(c, connected && row.macOnline, unsent.has(c.chatId)))) });
    }
  }

  // A cloud workspace goes under the project of its owner/repo, never one that only shares the name.
  const repos = new Map(mirror.rows.flatMap((r) => (r.repo ? [[r.repo.toLowerCase(), r.projectId] as const] : [])));
  const saved = connected ? '' : input.syncedAt === null ? ' · saved' : ` · saved, as of ${phoneAsOf(input.syncedAt, now)}`;
  for (const workspace of input.cloud) {
    const place = input.places[workspace.id];
    if (place?.orchestration) continue; // under Orchestration (`phoneCloudOrchestration`)
    // Only chats no row above stands for: a copy of a chat listed there is that chat, not another.
    const all = place?.chatIds ?? [];
    const own = all.filter((id) => !listed.has(id) && !hidden(workspace.id, place?.chats?.find((c) => c.id === id) ?? { id }, false));
    // With no chat there is no agent: it is listed nowhere.
    if (own.length === 0 && (all.length > 0 || place?.chats)) continue;
    const repo = place?.repo?.toLowerCase() ?? '';
    const project =
      (repo ? (out.find((p) => p.repo?.toLowerCase() === repo) ?? byId.get(repos.get(repo) ?? '')) : undefined) ??
      byId.get(`repo:${repo}`) ??
      add({ id: `repo:${repo}`, name: cloudProjectName(place?.repo, out), path: '', ...(place?.repo ? { repo: place.repo } : {}), worktrees: [] });
    const rows = (place?.chats ?? []).filter((c) => own.includes(c.id)).map((c) => cloudChat(c, connected, unsent.has(c.id)));
    const kept = place?.kept ? ' · kept to finish what stopped there' : '';
    const meta = workspace.meta ? ` · ${workspace.meta}` : '';
    project.worktrees.push({ id: workspace.id, cloud: workspace.id, label: workspace.title, where: `Your cloud${kept}${meta}${saved}`, readOnly: true, chats: rows });
  }

  // One still starting is listed in its project, which is listed for it if nothing else would.
  for (const entry of phoneStillStarting(mirror.starting, input.places)) {
    if (entry.kind === 'orchestration') continue;
    const project = byId.get(entry.projectId) ?? add({ id: entry.projectId, name: entry.project, path: '', ...(entry.repo ? { repo: entry.repo } : {}), worktrees: [] });
    // Never onto the live list's own object.
    project.starting = [...(project.starting ?? []), entry];
  }

  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Those asked for and not yet listed as a cloud chat; one that failed stays until dismissed. */
export function phoneStillStarting(starting: PhoneNewChat[] | undefined, places: Record<string, PhoneCloudPlace>): PhoneNewChat[] {
  const there = new Set(Object.values(places).flatMap((p) => p.chatIds));
  // One not known to have failed goes too once the chat is listed: the host had it after all.
  return (starting ?? []).filter((entry) => (entry.failed && !entry.unsure) || !there.has(entry.chatId));
}

/**
 * A copy the Mac said is no one's entry (`cloudRetired`). That list is as old as the Mac's last word, and a later
 * takeover reuses the same workspace and chat ids, so what the cloud says now wins: a copy with an open question or
 * a running turn and one the Mac's row says the cloud leads are shown. `kept` also shows one on its chat's row,
 * never as an entry of its own: its chat archived on the Mac would come back as a second one.
 */
function phoneHiddenCopy(cloudRetired: string[] | undefined, leadTarget = new Map<string, string>()) {
  const retired = new Set(cloudRetired);
  return (workspaceId: string, chat: { id: string; preview?: string; running?: boolean }, kept: boolean) =>
    retired.has(copyKey(workspaceId, chat.id)) && !kept && leadTarget.get(chat.id) !== workspaceId && !cloudState(chat);
}

/** What the cloud is doing with a chat, when that is something: the only time it is said. */
function cloudState(chat: { preview?: string; running?: boolean }): 'Waiting on you' | 'Working' | null {
  return chat.preview === 'Waiting on you' ? 'Waiting on you' : chat.running ? 'Working' : null;
}

function cloudChat(chat: PhoneCloudPlaceChat, connected: boolean, notSent: boolean): ListChat {
  const at = new Date(chat.updatedAt);
  return { id: chat.id, title: chat.title, updatedAt: (Number.isNaN(at.getTime()) ? new Date(0) : at).toISOString(), status: connected && chat.running ? 'running' : 'idle', preview: notSent ? NOT_SENT : chat.preview };
}

/**
 * The cloud's orchestration chats, for the Orchestration section, newest first:
 * the connected Mac's own list leaves them out (the cloud runs them). `cloud`
 * is the workspace a chat's messages go to.
 */
export function phoneCloudOrchestration(input: {
  connected: boolean;
  notSent?: string[];
  cloud: PhoneCloudWorkspace[];
  places: Record<string, PhoneCloudPlace>;
  cloudRetired?: string[];
}): (ListChat & { cloud: string })[] {
  const unsent = new Set(input.notSent);
  const hidden = phoneHiddenCopy(input.cloudRetired);
  return input.cloud.flatMap((w) => {
    const place = input.places[w.id];
    if (!place?.orchestration) return [];
    return (place.chats ?? []).filter((c) => !hidden(w.id, c, place.kept === true)).map((c) => ({ ...cloudChat(c, input.connected, unsent.has(c.id)), cloud: w.id }));
  });
}

/**
 * Whether the sheet on a chat that moved to the Mac gives way to the Mac's live
 * view. Only the Mac this cloud host copies has that chat, not another one the
 * phone is connected to; and never over something typed and not yet sent.
 */
export function phoneHandsOver(shown: PhoneChatRef, live: LiveList<ListProject> | null, host: string, rows: MirrorRow[], typed: { draft: string; busy: boolean; plan: boolean }): boolean {
  return shown.kind === 'mac' && shown.moved === true && live !== null && !typed.busy && !typed.plan && !typed.draft.trim() && isMirrorSource(live, host, rows);
}

/**
 * The sheet's Plan switch. `pick`: what the person set for the next message; `row`: what the cloud chat says now;
 * `was`: what it last said. A message to the Mac carries no Plan setting, so a chat that moved there with the switch
 * on holds its send until the person turns it off: a plan asked for is not acted on.
 */
export function phonePlan(kind: PhoneChatRef['kind'], pick: boolean | null, row: boolean | undefined, was: boolean): { on: boolean; held: boolean } {
  const on = pick ?? row ?? was;
  return { on, held: kind === 'mac' && on };
}

/**
 * A chat is read and written on the side that leads it (F11), so one already on
 * screen follows the lead. Until the cloud's workspace lists the chat, a
 * message for it still waits for the Mac.
 */
export function phoneLeadRef(ref: PhoneChatRef, view: { mirror: { rows: MirrorRow[] }; workspaces: PhoneCloudWorkspace[]; places: Record<string, PhoneCloudPlace> }): PhoneChatRef {
  const row = view.mirror.rows.find((r) => r.chats.some((c) => c.chatId === ref.chatId));
  // A copy kept to finish what stopped there is its own place: what is opened in it stays in it.
  // Its work went back to the Mac, and the host has no copy of this chat (an orchestration chat has none).
  if (!row && ref.kind === 'cloud' && view.places[ref.workspaceId]?.returned) return { kind: 'mac', chatId: ref.chatId, title: ref.title, moved: true };
  if (!row || (ref.kind === 'cloud' && view.places[ref.workspaceId]?.kept)) return ref;
  if (row.leader === 'cloud') {
    // Only the workspace that leads it, never an older copy that also has the chat.
    const there = row.target && view.places[row.target]?.chatIds.includes(ref.chatId) ? row.target : null;
    if (ref.kind === 'cloud' && ref.workspaceId === there) return ref;
    return there ? { kind: 'cloud', workspaceId: there, chatId: ref.chatId, title: ref.title } : ref.kind === 'mac' ? ref : { kind: 'mac', chatId: ref.chatId, title: ref.title };
  }
  return ref.kind === 'cloud' ? { kind: 'mac', chatId: ref.chatId, title: ref.title } : ref;
}
