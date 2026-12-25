import { agentKindLabel } from '../agents/agent-label.js';
import { requireAgent } from '../detect/detect.js';
import { crossAgentReviewEnabled } from '../store/app-settings.js';
import { listThreads } from '../store/thread-store.js';
import { sameWorktreePath } from '../threads/chat-tabs.js';
import { isRetiredHarnessChat } from '../types/acp-harness-id.js';
import type { AgentKind, StoredAcpHarnessId, Thread } from '../types/thread.js';
import { REVIEW_TAB_TITLE } from './review-write-gate.js';

/**
 * Which agent runs a Review. A different agent than the one that wrote the
 * changes catches different mistakes, so Review picks another installed,
 * signed-in agent by default (Settings → Advanced turns it off).
 */

export interface ReviewAgentRef {
  agent: AgentKind;
  acpHarness?: StoredAcpHarnessId | null;
}

export interface ReviewerChoice extends ReviewAgentRef {
  /** First line of the review chat: which agent reviews and why. */
  note: string;
}

type AuthorThread = Pick<
  Thread,
  'id' | 'title' | 'status' | 'agent' | 'acpHarness' | 'messages' | 'createdAt'
>;

/** Agents that can review a local checkout, in preference order. Brightsy runs in the cloud. */
const REVIEWERS: AgentKind[] = ['claude', 'codex', 'cursor', 'opencode'];

/** Claude → Codex first; every other author → Claude first. Never the author. */
export function reviewerOrder(author: AgentKind): AgentKind[] {
  return REVIEWERS.filter((agent) => agent !== author);
}

const GIT_COMMIT_RE = /\bgit\b(?:\s+-[cC]\s+\S+)*\s+commit\b/;

/** Timestamp of the last agent message in this chat that ran `git commit`. */
function lastCommitTs(thread: AuthorThread): string | null {
  let last: string | null = null;
  for (const message of thread.messages ?? []) {
    if (message.role !== 'agent') continue;
    const committed = (message.parts ?? []).some((part) => {
      if (part.type !== 'tool') return false;
      const command = part.input?.command;
      const text = `${part.detail ?? ''} ${typeof command === 'string' ? command : ''}`;
      return GIT_COMMIT_RE.test(text);
    });
    if (committed && (!last || message.ts > last)) last = message.ts;
  }
  return last;
}

function refOf(thread: AuthorThread): ReviewAgentRef {
  return thread.agent === 'acp'
    ? { agent: 'acp', acpHarness: thread.acpHarness ?? null }
    : { agent: thread.agent };
}

/**
 * The agent that wrote the workspace's changes: the chat that made the latest
 * commit (archived chats count, so archiving the author does not hide it),
 * else the workspace's first live agent. Review chats are never the author.
 */
export function reviewAuthor(from: AuthorThread, chats: AuthorThread[]): ReviewAgentRef {
  const pool = chats.some((thread) => thread.id === from.id) ? chats : [from, ...chats];
  const writers = pool.filter((thread) => thread.title.trim() !== REVIEW_TAB_TITLE);
  let committer: AuthorThread | null = null;
  let committedAt = '';
  for (const thread of writers) {
    const ts = lastCommitTs(thread);
    if (ts && ts > committedAt) {
      committer = thread;
      committedAt = ts;
    }
  }
  if (committer) return refOf(committer);
  const first = writers
    .filter((thread) => thread.status !== 'archived')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  return refOf(first ?? from);
}

/**
 * Pick the reviewer for `author`: the first available agent in
 * {@link reviewerOrder}, else the author's own agent with a note saying so.
 */
export async function selectReviewAgent(input: {
  author: ReviewAgentRef;
  isAvailable: (agent: AgentKind) => Promise<boolean>;
}): Promise<ReviewerChoice> {
  const { author } = input;
  const authorLabel = agentKindLabel(author.agent, author.acpHarness);
  for (const agent of reviewerOrder(author.agent)) {
    if (!(await input.isAvailable(agent))) continue;
    return {
      agent,
      note: `Reviewing on ${agentKindLabel(agent)}, a different agent from ${authorLabel}, which wrote these changes.`,
    };
  }
  return {
    ...author,
    note: `Reviewing on ${authorLabel}, the agent that wrote these changes: no other agent is installed and signed in.`,
  };
}

async function agentSignedIn(agent: AgentKind): Promise<boolean> {
  try {
    await requireAgent(agent);
    return true;
  } catch {
    return false;
  }
}

/**
 * Archived chats from this workspace: same checkout, project, and branch. A
 * later workspace can reuse a freed checkout folder; its branch differs.
 */
function archivedWorkspaceChats(from: Thread): Thread[] {
  return listThreads({ includeArchived: true }).filter(
    (thread) =>
      thread.status === 'archived' &&
      Boolean(thread.worktreePath) &&
      sameWorktreePath(thread.worktreePath, from.worktreePath) &&
      thread.repoPath === from.repoPath &&
      thread.branchName === from.branchName,
  );
}

/**
 * Reviewer for {@link requestReview}: reads the setting and probes agents
 * one at a time in order (never every detector). A review-inbox PR chat
 * (`sourceType=pr`) has no author agent here, so it keeps today's agent.
 */
export async function chooseReviewAgent(
  from: Thread,
  siblings: Thread[],
): Promise<ReviewerChoice | null> {
  if (from.sourceType === 'pr' || !crossAgentReviewEnabled()) return null;
  const choice = await selectReviewAgent({
    author: reviewAuthor(from, [...siblings, ...archivedWorkspaceChats(from)]),
    isAvailable: agentSignedIn,
  });
  // The "review on the author" fallback cannot use a harness that no longer runs.
  return isRetiredHarnessChat(choice) ? null : choice;
}
