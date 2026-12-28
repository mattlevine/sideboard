import { agentKindLabel } from '../agents/agent-label.js';
import { requireAgent } from '../detect/detect.js';
import { activeAgentLimit, type AgentLimit } from '../store/agent-limits.js';
import { crossAgentReviewEnabled } from '../store/app-settings.js';
import { listThreads } from '../store/thread-store.js';
import { sameWorktreePath } from '../threads/chat-tabs.js';
import type { AcpHarnessId, AgentKind, Thread } from '../types/thread.js';
import { REVIEW_TAB_TITLE } from './review-write-gate.js';

/**
 * Which agent runs a Review. A different agent than the one that wrote the
 * changes catches different mistakes, so Review picks another installed,
 * signed-in agent by default (Settings → Advanced turns it off). An agent at
 * its usage limit is passed over until the limit resets.
 */

export interface ReviewAgentRef {
  agent: AgentKind;
  acpHarness?: AcpHarnessId | null;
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

/** “Codex is at its usage limit until 8:58 AM” */
function limitPhrase(label: string, limit: AgentLimit, now: Date): string {
  if (!limit.resetKnown) return `${label} recently hit its usage limit and gave no reset time`;
  const until = new Date(limit.until);
  const time = until.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const day =
    until.toDateString() === now.toDateString()
      ? ''
      : `${until.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, `;
  return `${label} is at its usage limit until ${day}${time}`;
}

/**
 * Pick the reviewer for `author`: the first available agent in
 * {@link reviewerOrder} that is not at its usage limit, else the author's own
 * agent with a note saying so.
 */
export async function selectReviewAgent(input: {
  author: ReviewAgentRef;
  isAvailable: (agent: AgentKind) => Promise<boolean>;
  /** The usage limit an agent is at now, if any. */
  limitFor?: (ref: ReviewAgentRef) => AgentLimit | null;
  now?: Date;
}): Promise<ReviewerChoice> {
  const { author, limitFor = () => null, now = new Date() } = input;
  const authorLabel = agentKindLabel(author.agent, author.acpHarness);
  const limited: string[] = [];
  const why = () => limited.map((phrase) => ` ${phrase}.`).join('');
  for (const agent of reviewerOrder(author.agent)) {
    if (!(await input.isAvailable(agent))) continue;
    const limit = limitFor({ agent });
    if (limit) {
      limited.push(limitPhrase(agentKindLabel(agent), limit, now));
      continue;
    }
    return {
      agent,
      note: `Reviewing on ${agentKindLabel(agent)}, a different agent from ${authorLabel}, which wrote these changes.${why()}`,
    };
  }
  const reason = limited.length
    ? `no other agent is available.${why()}`
    : 'no other agent is installed and signed in.';
  const own = limitFor(author);
  const warning = own ? ` ${limitPhrase(authorLabel, own, now)}, so this review may fail.` : '';
  return {
    ...author,
    note: `Reviewing on ${authorLabel}, the agent that wrote these changes: ${reason}${warning}`,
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
  return selectReviewAgent({
    author: reviewAuthor(from, [...siblings, ...archivedWorkspaceChats(from)]),
    isAvailable: agentSignedIn,
    limitFor: (ref) => activeAgentLimit(ref),
  });
}
