import { acpHarnessLabel } from '../agents/acp-harness.js';
import { requireAgent } from '../detect/detect.js';
import { crossAgentReviewEnabled } from '../store/app-settings.js';
import type { AcpHarnessId, AgentKind, Thread } from '../types/thread.js';
import { REVIEW_TAB_TITLE } from './review-write-gate.js';

/**
 * Which agent runs a Review. A different agent than the one that wrote the
 * changes catches different mistakes, so Review picks another installed,
 * signed-in agent by default (Settings → Advanced turns it off).
 */

export interface ReviewAgentRef {
  agent: AgentKind;
  acpHarness?: AcpHarnessId | null;
}

export interface ReviewerChoice extends ReviewAgentRef {
  /** The agent that wrote the changes. */
  author: ReviewAgentRef;
  /** False when no other agent was available and Review stays on the author's agent. */
  switched: boolean;
  /** First line of the review chat: which agent reviews and why. */
  note: string;
}

type AuthorThread = Pick<
  Thread,
  'id' | 'title' | 'status' | 'agent' | 'acpHarness' | 'messages' | 'createdAt'
>;

const AGENT_LABELS: Record<AgentKind, string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  // Cursor became Grok Build on 2026-11-30; the kind id stays `cursor`.
  cursor: 'Grok Build',
  brightsy: 'Brightsy',
  acp: 'ACP',
};

/** Agents that can review a local checkout. Brightsy runs in the cloud. */
const REVIEWERS: AgentKind[] = ['claude', 'codex', 'cursor', 'opencode'];

export function reviewAgentLabel(ref: ReviewAgentRef): string {
  return ref.agent === 'acp' ? acpHarnessLabel(ref.acpHarness) : AGENT_LABELS[ref.agent];
}

/** Claude → Codex first; every other author → Claude first. Never the author. */
export function reviewerOrder(author: AgentKind): AgentKind[] {
  const order: AgentKind[] =
    author === 'claude' ? ['codex', 'cursor', 'opencode'] : REVIEWERS;
  return order.filter((agent) => agent !== author);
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
 * commit, else the workspace's first agent. Review chats are never the author.
 */
export function reviewAuthor(from: AuthorThread, siblings: AuthorThread[]): ReviewAgentRef {
  const seen = new Set<string>();
  const writers = [from, ...siblings].filter((thread) => {
    if (seen.has(thread.id)) return false;
    seen.add(thread.id);
    return thread.status !== 'archived' && thread.title.trim() !== REVIEW_TAB_TITLE;
  });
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
  const first = [...writers].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  return refOf(first ?? from);
}

/**
 * Pick the reviewer for `author`. Null when the setting is off (Review keeps
 * today's agent). Falls back to the author's agent, with a note, when no other
 * agent is installed and signed in.
 */
export async function selectReviewAgent(input: {
  author: ReviewAgentRef;
  enabled: boolean;
  isAvailable: (agent: AgentKind) => Promise<boolean>;
}): Promise<ReviewerChoice | null> {
  const { author } = input;
  if (!input.enabled) return null;
  const authorLabel = reviewAgentLabel(author);
  for (const agent of reviewerOrder(author.agent)) {
    if (!(await input.isAvailable(agent))) continue;
    return {
      agent,
      author,
      switched: true,
      note: `Reviewing on ${reviewAgentLabel({ agent })}, a different agent from ${authorLabel}, which wrote these changes.`,
    };
  }
  return {
    ...author,
    author,
    switched: false,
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
 * Host default for {@link requestReview}: reads the setting and probes agents
 * one at a time in order (never every detector). A review-inbox PR chat
 * (`sourceType=pr`) has no author agent here, so it keeps today's agent.
 */
export async function chooseReviewAgent(
  from: Thread,
  siblings: Thread[],
): Promise<ReviewerChoice | null> {
  if (from.sourceType === 'pr') return null;
  return selectReviewAgent({
    author: reviewAuthor(from, siblings),
    enabled: crossAgentReviewEnabled(),
    isAvailable: agentSignedIn,
  });
}
