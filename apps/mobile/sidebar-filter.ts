/**
 * Phone sidebar filter. Same rules as the desktop left sidebar:
 * a workspace stays listed only when it has every selected tag, and the
 * text query matches a workspace the way the desktop haystack does.
 */

export type SidebarChat = {
  title: string;
  agent?: string;
  acpHarness?: string;
  preview?: string;
  /** The person's Lead (`phone-lead.ts`): found by "lead" and by its role. */
  lead?: boolean;
  role?: string;
};

export type SidebarWorktree<C extends SidebarChat = SidebarChat> = {
  label: string;
  /** Checkout nickname, when the row title is a PR or renamed branch. */
  workspace?: string | null;
  tags?: readonly string[] | null;
  chats: C[];
};

export type SidebarProject<
  C extends SidebarChat = SidebarChat,
  W extends SidebarWorktree<C> = SidebarWorktree<C>,
> = {
  name: string;
  path: string;
  worktrees: W[];
};

export function togglePhoneTagFilter(selected: readonly string[], tag: string): string[] {
  const key = tag.toLowerCase();
  if (selected.some((item) => item.toLowerCase() === key)) {
    return selected.filter((item) => item.toLowerCase() !== key);
  }
  return [...selected, tag];
}

/** Distinct tags in sidebar order. Selected tags that disappeared stay listed. */
export function phoneTagChoices(
  projects: readonly { worktrees: readonly { tags?: readonly string[] | null }[] }[],
  selected: readonly string[] = [],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const tag = raw.trim().replace(/\s+/g, ' ');
    if (!tag) return;
    const key = tag.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(tag);
  };
  for (const project of projects) {
    for (const worktree of project.worktrees) {
      for (const tag of worktree.tags ?? []) push(tag);
    }
  }
  const extra = selected.filter((tag) => !seen.has(tag.trim().toLowerCase()));
  return extra.length > 0 ? [...extra, ...out] : out;
}

function hasEveryTag(tags: readonly string[] | null | undefined, selected: readonly string[]): boolean {
  if (selected.length === 0) return true;
  const have = new Set((tags ?? []).map((tag) => tag.toLowerCase()));
  return selected.every((tag) => have.has(tag.toLowerCase()));
}

function chatHay<C extends SidebarChat>(
  projectName: string,
  worktree: SidebarWorktree<C>,
  chat: C,
): string {
  return `${worktree.label} ${worktree.workspace ?? ''} ${chat.title} ${chat.agent ?? ''} ${chat.acpHarness ?? ''} ${chat.preview ?? ''} ${projectName} ${(worktree.tags ?? []).join(' ')}`.toLowerCase();
}

export function filterPhoneOrchestration<T extends SidebarChat>(
  chats: readonly T[],
  query: string,
): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...chats];
  return chats.filter((chat) =>
    `${chat.title} ${chat.agent ?? ''} ${chat.acpHarness ?? ''} ${chat.preview ?? ''} ${chat.lead ? `lead ${chat.role ?? ''}` : ''} global orchestration`.toLowerCase().includes(q),
  );
}

/** The Orchestration block stays when the query names it, even with no matching chats. */
export function phoneOrchestrationVisible<T extends SidebarChat>(
  chats: readonly T[],
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (filterPhoneOrchestration(chats, q).length > 0) return true;
  return 'orchestration'.includes(q) || 'global'.includes(q);
}

export function filterPhoneProjects<
  C extends SidebarChat,
  W extends SidebarWorktree<C>,
  P extends SidebarProject<C, W>,
>(projects: readonly P[], query: string, selectedTags: readonly string[]): P[] {
  const q = query.trim().toLowerCase();
  const filtering = q.length > 0 || selectedTags.length > 0;
  const out: P[] = [];
  for (const project of projects) {
    let changed = false;
    const worktrees: W[] = [];
    for (const worktree of project.worktrees) {
      if (!hasEveryTag(worktree.tags, selectedTags)) {
        changed = true;
        continue;
      }
      if (!q) {
        worktrees.push(worktree);
        continue;
      }
      const chats = worktree.chats.filter((chat) => chatHay(project.name, worktree, chat).includes(q));
      if (chats.length === 0) {
        const bare = `${project.name} ${worktree.label} ${worktree.workspace ?? ''} ${(worktree.tags ?? []).join(' ')}`.toLowerCase();
        if (bare.includes(q)) worktrees.push(worktree);
        else changed = true;
        continue;
      }
      if (chats.length === worktree.chats.length) worktrees.push(worktree);
      else {
        changed = true;
        worktrees.push({ ...worktree, chats });
      }
    }
    if (worktrees.length === 0) {
      if (filtering) continue;
      out.push(project);
      continue;
    }
    out.push(changed ? { ...project, worktrees } : project);
  }
  return out;
}

/** Orchestration row fields the Mac sends for the org tree (`listPhoneChats`). */
export type PhoneOrgRow = {
  id: string;
  /** Row id of the orchestrator this sub-orchestrator reports to (listed above it). */
  reportsTo?: string;
  /** Sub-orchestrator level; absent at the top. */
  depth?: number;
  /** Earlier quota-chain chats this row stands for. */
  earlierIds?: string[];
};

/** Indent level for a row; 0 when the orchestrator it reports to is filtered out. */
export function phoneOrgIndent(chat: PhoneOrgRow, shownIds: ReadonlySet<string>): number {
  if (!chat.reportsTo || !shownIds.has(chat.reportsTo)) return 0;
  return Math.max(1, Math.min(chat.depth ?? 1, 2));
}

/** Earlier quota-chain chat id → the row that stands for it now. */
export function phoneChainTips(rows: readonly PhoneOrgRow[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const row of rows) for (const id of row.earlierIds ?? []) if (id && id !== row.id) out.set(id, row.id);
  return out;
}

/**
 * Every chat id the sidebar lists, plus earlier quota-chain ids (they open as
 * their row), and the row the open chat should follow after a quota failover.
 */
export function phoneSidebarChatIds(
  orchestration: readonly PhoneOrgRow[],
  projects: ReadonlyArray<{ worktrees?: ReadonlyArray<{ chats?: ReadonlyArray<{ id?: string } | null> }> }>,
  activeId: string | null,
): { ids: Set<string>; tip?: string } {
  const ids = new Set(orchestration.map((row) => row.id));
  for (const project of projects) {
    for (const worktree of project.worktrees ?? []) {
      for (const chat of worktree.chats ?? []) if (chat?.id) ids.add(chat.id);
    }
  }
  const tips = phoneChainTips(orchestration);
  for (const earlier of tips.keys()) ids.add(earlier);
  const tip = activeId ? tips.get(activeId) : undefined;
  return tip ? { ids, tip } : { ids };
}
