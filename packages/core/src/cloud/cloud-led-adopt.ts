import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveGithubRepoSlug } from '../git/worktree.js';
import { createGlobalChat, isGlobalRepoPath } from '../store/global-workspace.js';
import { listWorkspaces } from '../store/workspaces.js';
import { createChatTab } from '../threads/chat-tabs.js';
import { createThread } from '../threads/create.js';
import { readThread } from '../store/thread-store.js';
import type { AgentKind, Thread } from '../types/thread.js';
import { agentMayRead, chatStartedBy } from './asked-by.js';
import type { CloudClient } from './client/cloud-client.js';
import { cloudLink, cloudLinks, linkCloudChat, noteUnsent } from './cloud-led.js';
import { idFor } from './born-return.js';
import { recordCloudChat } from './cloud-led-worktree.js';
import { macCloudDir } from './mac-state.js';
import { visibleRows, type CloudChatView, type CloudRow } from './workspace-rows.js';

/**
 * A cloud workspace this Mac has no chat for gets one (docs/system/self-hosted-cloud.md
 * §25.6, C2 and C11): a worktree of the project from the workspace's branch on
 * GitHub, linked to the cloud chat. Only the worktree: no setup script runs, so
 * nothing from a branch runs on the Mac without the person. The workspaces that
 * were already there the first time (an upgrade, a new Mac) get the chat only,
 * and their worktree when it is needed (cloud-led-worktree.ts).
 */

export type AdoptDeps = {
  /** This Mac's projects and their GitHub `owner/name`. */
  projects(): Promise<{ repoPath: string; repo: string }[]>;
  /**
   * `later`: the chat's record only; its worktree is made when it is needed. `id`: the chat keeps the cloud's id,
   * as one this Mac takes back does (born-return.ts).
   */
  create(input: { repoPath: string; branch: string; title: string; agent: AgentKind; later: boolean; id?: string }): Promise<Thread>;
  /** Another chat in the workspace's worktree. */
  tab(input: { from: string; title: string; agent: AgentKind; id?: string }): Thread;
  /** An orchestration chat's record: no project and no worktree. */
  orchestration?(input: { title: string; agent: AgentKind; id?: string }): Thread;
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
  async create({ repoPath, branch, title, agent, later, id }) {
    if (later) return recordCloudChat({ repoPath, branch, title, agent, ...(id ? { id } : {}) });
    const from = (sourceRef: string) => createThread({ sourceType: 'branch', sourceRef, repoPath, title, agent, reuseExisting: false }, undefined, id);
    // A branch only the cloud has so far: the worktree starts from the default branch.
    return from(branch || 'default').catch((err) => (branch ? from('default') : Promise.reject(err)));
  },
  tab: ({ from, title, agent, id }) => createChatTab({ fromThreadId: from, title, agent, ...(id ? { id } : {}) }),
  orchestration: ({ title, agent, id }) => createGlobalChat({ title, agent, ...(id ? { id } : {}) }),
};

/** After a failure (the agent not installed, a fetch that failed), tried again this much later. */
const RETRY_MS = 10 * 60_000;

const beforeFile = () => join(macCloudDir(), 'led-before.json');

/**
 * The workspaces there the first time this Mac made chats, kept from then on.
 * Null while that cannot be told (the cloud not yet read): nothing is made then.
 */
async function foundAtFirst(client: CloudClient): Promise<Set<string> | null> {
  try {
    return new Set(JSON.parse(readFileSync(beforeFile(), 'utf8')) as string[]);
  } catch {
    if (!(await client.catchUp().then(() => true, () => false))) return null;
    const ids = visibleRows(client.state.rows ?? {}).map((row) => row.workspaceId);
    mkdirSync(macCloudDir(), { recursive: true, mode: 0o700 });
    writeFileSync(beforeFile(), `${JSON.stringify(ids)}\n`, { mode: 0o600 });
    return new Set(ids);
  }
}

/** The row's chats, and those whose first message never reached the workspace (C11): the person is told in them. */
function chatsOf(row: CloudRow): CloudChatView[] {
  const never = Object.values(row.unsent ?? {}).filter((u) => !row.chats[u.chatId]);
  return [...Object.values(row.chats), ...never.map((u) => ({ chatId: u.chatId, title: u.title, turn: null, archived: false, owner: null, queued: 0, ...(u.startedBy ? { startedBy: u.startedBy } : {}) }))];
}

const agentOf = (row: CloudRow): AgentKind => (row.harness === 'codex' ? 'codex' : 'claude');

export async function adoptCloudWorkspaces(client: CloudClient, failed: Map<string, number>, deps: AdoptDeps = localAdoptDeps): Promise<void> {
  const before = await foundAtFirst(client);
  if (!before) return;
  const links = Object.entries(cloudLinks());
  const linked = new Set(links.map(([, l]) => `${l.workspaceId}/${l.chatId}`));
  const wanted = visibleRows(client.state.rows ?? {})
    // One whose work is on a Mac takes nothing more, so a chat of it deleted here is not made again.
    .filter((row) => row.lifecycle === 'live' && !row.returned && (row.repo || row.kind === 'orchestration'))
    // An automation's run workspace is never adopted: its chats come home as records (automation/mac-run-chats.ts),
    // and a worktree here would take the files a run was given for changes of the checkout.
    .filter((row) => !row.promptAutomation && row.kind !== 'automation')
    // F11: a workspace the cloud took over runs chats this Mac has, under their own ids. They are not made again.
    // One this Mac is to take back has its chats here under the cloud's ids, and one added there since is new.
    .filter((row) => (row.forMac && !row.kept) || !Object.keys(row.chats).some((chatId) => readThread(chatId)))
    .flatMap((row) => chatsOf(row).filter((c) => !c.archived && !linked.has(`${row.workspaceId}/${c.chatId}`) && !readThread(c.chatId)).map((chat) => ({ row, chat })))
    .filter(({ row, chat }) => Date.now() - (failed.get(`${row.workspaceId}/${chat.chatId}`) ?? 0) >= RETRY_MS);
  if (wanted.length === 0) return;
  const projects = wanted.some(({ row }) => row.kind !== 'orchestration') ? await deps.projects() : [];
  /** The chat that holds each workspace's worktree here. */
  const holder = new Map(links.filter(([id]) => (readThread(id)?.status ?? 'archived') !== 'archived').map(([id, l]) => [l.workspaceId, id]));
  for (const { row, chat } of wanted) {
    const startedBy = chatStartedBy(row.startedBy, chat.startedBy);
    if (row.kind === 'orchestration') {
      // §26.6: nothing to check out. It opens as an orchestration chat whose turns run in the cloud, until
      // one started with this Mac away is taken back (born-return.ts).
      try {
        const thread = (deps.orchestration ?? localAdoptDeps.orchestration!)({ title: agentMayRead(startedBy) ? chat.title || row.title || 'Orchestration' : 'Orchestration (assistant)', agent: agentOf(row), ...idFor(row, chat.chatId) });
        linkCloudChat(thread.id, { workspaceId: row.workspaceId, chatId: chat.chatId, startedBy });
        noteUnsent(thread.id, row.unsent?.[chat.chatId], Boolean(row.chats[chat.chatId]));
      } catch {
        failed.set(`${row.workspaceId}/${chat.chatId}`, Date.now());
      }
      continue;
    }
    const project = projects.find((p) => p.repo.toLowerCase() === row.repo!.toLowerCase());
    if (!project) {
      failed.set(`${row.workspaceId}/${chat.chatId}`, Date.now());
      continue;
    }
    // An assistant's title is its first message's opening: agents see titles, so it is not kept (§26.3).
    const title = agentMayRead(startedBy) ? chat.title || row.title || 'Cloud chat' : `Cloud chat (assistant) · ${row.repo}`;
    try {
      const from = holder.get(row.workspaceId);
      const id = idFor(row, chat.chatId);
      // Nothing has run for a chat the workspace never had: no folder until it is opened.
      const later = !from && (before.has(row.workspaceId) || !row.chats[chat.chatId]);
      const thread = from ? deps.tab({ from, title, agent: agentOf(row), ...id }) : await deps.create({ repoPath: project.repoPath, branch: row.branch ?? '', title, agent: agentOf(row), later, ...id });
      const pending = from ? cloudLink(from)?.pending : later ? { worktreePath: thread.worktreePath, branch: row.branch ?? '' } : undefined;
      linkCloudChat(thread.id, { workspaceId: row.workspaceId, chatId: chat.chatId, startedBy, ...(pending ? { pending } : {}) });
      // Told at once, not at the next pass.
      noteUnsent(thread.id, row.unsent?.[chat.chatId], Boolean(row.chats[chat.chatId]));
      holder.set(row.workspaceId, thread.id);
    } catch {
      failed.set(`${row.workspaceId}/${chat.chatId}`, Date.now());
    }
  }
}
