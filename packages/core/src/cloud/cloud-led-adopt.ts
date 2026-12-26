import { resolveGithubRepoSlug } from '../git/worktree.js';
import { isGlobalRepoPath } from '../store/global-workspace.js';
import { listWorkspaces } from '../store/workspaces.js';
import { createChatTab } from '../threads/chat-tabs.js';
import { createThread } from '../threads/create.js';
import { readThread } from '../store/thread-store.js';
import type { AgentKind, Thread } from '../types/thread.js';
import { agentMayRead, chatStartedBy } from './asked-by.js';
import type { CloudClient } from './client/cloud-client.js';
import { cloudLinks, linkCloudChat } from './cloud-led.js';
import { visibleRows, type CloudRow } from './workspace-rows.js';

/**
 * A cloud workspace this Mac has no chat for gets one (docs/system/self-hosted-cloud.md
 * §25.6, C2 and C11): a worktree of the project from the workspace's branch on
 * GitHub, linked to the cloud chat. Only the worktree: no setup script runs, so
 * nothing from a branch runs on the Mac without the person.
 */

export type AdoptDeps = {
  /** This Mac's projects and their GitHub `owner/name`. */
  projects(): Promise<{ repoPath: string; repo: string }[]>;
  create(input: { repoPath: string; branch: string; title: string; agent: AgentKind }): Promise<Thread>;
  /** Another chat in the workspace's worktree. */
  tab(input: { from: string; title: string; agent: AgentKind }): Thread;
};

export const localAdoptDeps: AdoptDeps = {
  async projects() {
    const found = await Promise.all(
      listWorkspaces()
        .filter((w) => !isGlobalRepoPath(w.path))
        .map(async (w) => ({ repoPath: w.path, repo: await resolveGithubRepoSlug(w.path).catch(() => null) })),
    );
    return found.flatMap((p) => (p.repo ? [{ repoPath: p.repoPath, repo: p.repo }] : []));
  },
  async create({ repoPath, branch, title, agent }) {
    const from = (sourceRef: string) => createThread({ sourceType: 'branch', sourceRef, repoPath, title, agent, reuseExisting: false });
    // A branch only the cloud has so far: the worktree starts from the default branch.
    return from(branch || 'default').catch((err) => (branch ? from('default') : Promise.reject(err)));
  },
  tab: ({ from, title, agent }) => createChatTab({ fromThreadId: from, title, agent }),
};

/** After a failure (the agent not installed, a fetch that failed), tried again this much later. */
const RETRY_MS = 10 * 60_000;

const agentOf = (row: CloudRow): AgentKind => (row.harness === 'codex' ? 'codex' : 'claude');

export async function adoptCloudWorkspaces(client: CloudClient, failed: Map<string, number>, deps: AdoptDeps = localAdoptDeps): Promise<void> {
  const links = Object.entries(cloudLinks());
  const linked = new Set(links.map(([, l]) => `${l.workspaceId}/${l.chatId}`));
  const wanted = visibleRows(client.state.rows ?? {})
    .filter((row) => row.lifecycle === 'live' && row.repo)
    .flatMap((row) => Object.values(row.chats).filter((c) => !c.archived && !linked.has(`${row.workspaceId}/${c.chatId}`)).map((chat) => ({ row, chat })))
    .filter(({ row, chat }) => Date.now() - (failed.get(`${row.workspaceId}/${chat.chatId}`) ?? 0) >= RETRY_MS);
  if (wanted.length === 0) return;
  const projects = await deps.projects();
  /** The chat that holds each workspace's worktree here. */
  const holder = new Map(links.filter(([id]) => (readThread(id)?.status ?? 'archived') !== 'archived').map(([id, l]) => [l.workspaceId, id]));
  for (const { row, chat } of wanted) {
    const project = projects.find((p) => p.repo.toLowerCase() === row.repo!.toLowerCase());
    if (!project) {
      failed.set(`${row.workspaceId}/${chat.chatId}`, Date.now());
      continue;
    }
    const startedBy = chatStartedBy(row.startedBy, chat.startedBy);
    // An assistant's title is its first message's opening: agents see titles, so it is not kept (§26.3).
    const title = agentMayRead(startedBy) ? chat.title || row.title || 'Cloud chat' : `Cloud chat (assistant) · ${row.repo}`;
    try {
      const from = holder.get(row.workspaceId);
      const thread = from ? deps.tab({ from, title, agent: agentOf(row) }) : await deps.create({ repoPath: project.repoPath, branch: row.branch ?? '', title, agent: agentOf(row) });
      linkCloudChat(thread.id, { workspaceId: row.workspaceId, chatId: chat.chatId, startedBy });
      holder.set(row.workspaceId, thread.id);
    } catch {
      failed.set(`${row.workspaceId}/${chat.chatId}`, Date.now());
    }
  }
}
