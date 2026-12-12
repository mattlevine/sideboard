/**
 * The autonomy dial: per project and per kind of action that leaves this Mac,
 * ask, allow, or never. Stored on the project profile (Settings → Projects).
 *
 * Only `post` is enforced so far: `.claude/skills/announce-on-x/post.mjs`
 * reads the same settings file and the same draft file. Keep the two in step
 * (see `docs/system/safety.md`, "The autonomy dial").
 *
 * Pure: the renderer imports this through `@sideboard/outbound-autonomy`.
 * Draft file IO is in `post-drafts.ts`.
 */

export const OUTBOUND_KINDS = ['merge', 'post', 'deploy', 'image'] as const;
export type OutboundKind = (typeof OUTBOUND_KINDS)[number];

export const OUTBOUND_POLICIES = ['ask', 'allow', 'never'] as const;
export type OutboundPolicy = (typeof OUTBOUND_POLICIES)[number];

/** Nothing leaves the machine without an answer unless the person allowed that kind. */
export const DEFAULT_OUTBOUND_POLICY: OutboundPolicy = 'ask';

/** Kinds the agent tooling enforces today. The rest are stored but not yet checked. */
export const ENFORCED_OUTBOUND_KINDS: readonly OutboundKind[] = ['post'];

export type OutboundPolicies = Partial<Record<OutboundKind, OutboundPolicy>>;

export function isOutboundKind(value: unknown): value is OutboundKind {
  return typeof value === 'string' && (OUTBOUND_KINDS as readonly string[]).includes(value);
}

export function normalizeOutboundPolicy(value: unknown): OutboundPolicy | null {
  return typeof value === 'string' && (OUTBOUND_POLICIES as readonly string[]).includes(value)
    ? (value as OutboundPolicy)
    : null;
}

/**
 * Keep only known kinds with a non-default policy. `ask` is the default, so it
 * is not written; an empty result means "every kind asks".
 */
export function normalizeOutboundPolicies(raw: unknown): OutboundPolicies | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: OutboundPolicies = {};
  for (const [kind, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isOutboundKind(kind)) continue;
    const policy = normalizeOutboundPolicy(value);
    if (policy && policy !== DEFAULT_OUTBOUND_POLICY) out[kind] = policy;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Apply a patch: a policy sets that kind, `null` returns it to the default. */
export function patchOutboundPolicies(
  current: OutboundPolicies | undefined,
  patch: Partial<Record<OutboundKind, OutboundPolicy | null>>,
): OutboundPolicies | undefined {
  const next: Record<string, unknown> = { ...(current ?? {}) };
  for (const [kind, value] of Object.entries(patch)) {
    if (!isOutboundKind(kind)) continue;
    if (value == null) delete next[kind];
    else if (normalizeOutboundPolicy(value)) next[kind] = value;
  }
  return normalizeOutboundPolicies(next);
}

export function outboundPolicyFor(
  policies: OutboundPolicies | undefined,
  kind: OutboundKind,
): OutboundPolicy {
  return policies?.[kind] ?? DEFAULT_OUTBOUND_POLICY;
}

// ── Post drafts ────────────────────────────────────────────────────────────

/** ask_user header that marks a post draft. post.mjs prints the same payload. */
export const POST_DRAFT_HEADER = 'Post to X';
export const POST_DRAFT_APPROVE = 'Post';
export const POST_DRAFT_DECLINE = "Don't post";

export type PostDraftStatus = 'pending' | 'approved' | 'declined' | 'posted' | 'skipped';

export type PostDraftAskQuestion = {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: Array<{ label: string; description?: string }>;
};

/** True when this ask_user set is one post draft with Post / Don't post. */
export function isPostDraftAsk(questions: readonly PostDraftAskQuestion[] | undefined | null): boolean {
  if (!questions || questions.length !== 1) return false;
  const q = questions[0]!;
  if (q.multiSelect) return false;
  if ((q.header ?? '').trim() !== POST_DRAFT_HEADER) return false;
  const labels = q.options.map((o) => o.label.trim());
  return labels.includes(POST_DRAFT_APPROVE) && labels.includes(POST_DRAFT_DECLINE);
}

/**
 * Read the person's answer to a post-draft ask from the message they sent.
 * The Needs you row, the chat picker, and the phone all send the formatted
 * answer (`→ Post`). A typed reply that is exactly the label counts too.
 * Anything else is not an answer to the draft.
 */
export function postDraftAnswer(
  questions: readonly PostDraftAskQuestion[] | undefined | null,
  message: string,
): 'approved' | 'declined' | null {
  if (!isPostDraftAsk(questions)) return null;
  const text = message.trim();
  const arrow = /→\s*(.+?)\s*$/m.exec(text);
  const picked = (arrow ? arrow[1]! : text).replace(/[.!]+$/, '').trim();
  if (picked === POST_DRAFT_APPROVE) return 'approved';
  if (picked === POST_DRAFT_DECLINE || picked === "Don’t post") return 'declined';
  return null;
}

export type PostGateResult =
  | { action: 'post' }
  | { action: 'skip'; reason: string }
  | { action: 'wait'; reason: string };

/**
 * The post gate post.mjs applies before anything reaches X.
 * allow posts; never skips; ask posts only an approved draft.
 */
export function postGate(policy: OutboundPolicy, draft: { status: PostDraftStatus } | null): PostGateResult {
  if (policy === 'allow') return { action: 'post' };
  if (policy === 'never') return { action: 'skip', reason: 'Posting is set to Never for this project' };
  if (!draft) return { action: 'wait', reason: 'No draft. Run draft first, then ask with the payload it prints.' };
  if (draft.status === 'approved') return { action: 'post' };
  if (draft.status === 'declined') return { action: 'skip', reason: "The person tapped Don't post" };
  if (draft.status === 'posted') return { action: 'skip', reason: 'Already posted' };
  if (draft.status === 'skipped') return { action: 'skip', reason: 'Already skipped' };
  return { action: 'wait', reason: 'Waiting for Post on Needs you' };
}
