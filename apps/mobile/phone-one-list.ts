import type { MirrorChatEntry, MirrorRow } from '../../packages/core/src/cloud/mirror-wire';
import { phoneAsOf, type PhoneCloudPlace, type PhoneCloudWorkspace } from './phone-cloud-view';

/**
 * The phone's one list (docs/system/self-hosted-cloud.md §25.7, C9): the
 * connected Mac's live projects, the cloud host's copy of the Mac's chats, and
 * the cloud workspaces, keyed by workspace and chat id. Live data wins; with
 * the Mac off the copy shows, saying how old it is. No React Native here, so
 * core's tests run it.
 */

export type ListChat = { id: string; title: string; status: string; preview: string; updatedAt: string; agent?: string };

export type ListWorktree = {
  id?: string;
  label: string;
  chats: ListChat[];
  tags?: string[];
  blockedBy?: string[];
  /** Which side leads, and how old the row is when it is a copy. Absent with no cloud host. */
  where?: string;
  /** Not from the connected Mac: nothing on the row acts on it. */
  readOnly?: boolean;
};

/** `path` is empty when no connected Mac has the project. */
export type ListProject<W extends ListWorktree = ListWorktree> = { id?: string; name: string; path: string; worktrees: W[] };

/** The connected Mac's list; `cloudHost` is the host it leads (an older Mac does not say). */
export type LiveList<P> = { projects: P[]; cloudHost: string | null };

export function listedChatIds(projects: ListProject[]): string[] {
  return projects.flatMap((p) => p.worktrees.flatMap((w) => w.chats.map((c) => c.id)));
}

/** Whether the connected Mac is the one the host's copy came from, so the copy adds nothing to its live list. */
export function isMirrorSource(live: LiveList<ListProject>, host: string, rows: MirrorRow[]): boolean {
  if (live.cloudHost === host) return true;
  const mirrored = new Set(rows.flatMap((r) => r.chats.map((c) => c.chatId)));
  return listedChatIds(live.projects).some((id) => mirrored.has(id));
}

/** A mirrored chat as a list row. With the Mac off nothing of it is running: what it was doing is past. */
function mirrorChat(chat: MirrorChatEntry, current: boolean): ListChat {
  const running = chat.status === 'running' || chat.status === 'queued';
  const meta = chat.waits
    ? current ? 'Waiting on you' : 'Was waiting on you'
    : running
      ? current ? 'Working' : 'Was working'
      : chat.status === 'error' || chat.status === 'broken' ? 'Error' : 'Tap to read';
  return { id: chat.chatId, title: chat.title || 'Untitled', agent: chat.agent, updatedAt: new Date(chat.updatedAt).toISOString(), status: current ? chat.status : 'idle', preview: meta };
}

export function mergePhoneList<P extends ListProject>(input: {
  live: LiveList<P> | null;
  /** The cloud host this phone is on. */
  host: string;
  /** The session with that host is open. */
  connected: boolean;
  /** When the cloud workspace rows were last caught up. */
  syncedAt: number | null;
  mirror: { rows: MirrorRow[]; gone?: Record<string, number> };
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
  for (const project of live?.projects ?? []) {
    for (const id of listedChatIds([project])) listed.add(id);
    add({ ...project, worktrees: project.worktrees.map((w) => ({ ...w, where: 'Your Mac' })) });
  }

  if (!live || !isMirrorSource(live, host, mirror.rows)) {
    for (const row of mirror.rows) {
      // Gone: the Mac's live list stopped naming it after this copy was made (archived, deleted).
      const chats = row.chats.filter((c) => !listed.has(c.chatId) && !((mirror.gone?.[c.chatId] ?? -1) >= row.syncedAt));
      if (chats.length === 0) continue;
      for (const c of chats) listed.add(c.chatId);
      const at = phoneAsOf(row.syncedAt, now);
      const where = !connected ? `Your Mac · saved, as of ${at}` : row.macOnline ? `Your Mac · as of ${at}` : `Your Mac · offline, as of ${at}`;
      const project = byId.get(row.projectId) ?? add({ id: row.projectId, name: row.project, path: '', worktrees: [] });
      project.worktrees.push({ id: row.id, label: row.title || 'Untitled', where, readOnly: true, chats: chats.map((c) => mirrorChat(c, connected && row.macOnline)) });
    }
  }

  // A cloud workspace goes under its repo's project: the Mac says each project's repo, else by name.
  const repos = new Map(mirror.rows.flatMap((r) => (r.repo ? [[r.repo.toLowerCase(), r.projectId] as const] : [])));
  const saved = connected ? '' : input.syncedAt === null ? ' · saved' : ` · saved, as of ${phoneAsOf(input.syncedAt, now)}`;
  for (const workspace of input.cloud) {
    const place = input.places[workspace.id];
    const chats = place?.chatIds ?? [];
    if (chats.length > 0 && chats.every((id) => listed.has(id))) continue;
    const repo = place?.repo?.toLowerCase();
    const name = place?.repo?.split('/').pop() || 'Cloud';
    const project =
      (repo ? byId.get(repos.get(repo) ?? '') : undefined) ??
      out.find((p) => p.name.toLowerCase() === name.toLowerCase()) ??
      add({ id: `repo:${repo ?? ''}`, name, path: '', worktrees: [] });
    project.worktrees.push({ id: workspace.id, label: workspace.title, where: `Your cloud · ${workspace.meta}${saved}`, readOnly: true, chats: [] });
  }

  return out.sort((a, b) => a.name.localeCompare(b.name));
}
